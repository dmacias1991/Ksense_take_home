const BASE_URL = "https://assessment.ksensetech.com/api";
const API_KEY =
  process.env.API_KEY || "ak_b43f99ab6b7aae9ff7e43b6cef8ccde78b00f8b6dbedd526";
const PAGE_LIMIT = 20;
const MAX_RETRIES = 6;

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function toNumber(value) {
  if (value === null || value === undefined || value === "") return null;
  if (typeof value === "number") return Number.isFinite(value) ? value : null;
  if (typeof value === "string") {
    const trimmed = value.trim();
    if (!trimmed) return null;
    const num = Number(trimmed);
    return Number.isFinite(num) ? num : null;
  }
  return null;
}

function parseBloodPressure(bp) {
  if (bp === null || bp === undefined || typeof bp !== "string") {
    return { systolic: null, diastolic: null, valid: false };
  }

  const trimmed = bp.trim();
  if (!trimmed) {
    return { systolic: null, diastolic: null, valid: false };
  }

  const match = trimmed.match(/^(\d+)\s*\/\s*(\d+)$/);
  if (!match) {
    return { systolic: null, diastolic: null, valid: false };
  }

  const systolic = Number(match[1]);
  const diastolic = Number(match[2]);

  if (!Number.isFinite(systolic) || !Number.isFinite(diastolic)) {
    return { systolic: null, diastolic: null, valid: false };
  }

  return { systolic, diastolic, valid: true };
}

function scoreBloodPressure(bp) {
  const { systolic, diastolic, valid } = parseBloodPressure(bp);
  if (!valid) return { score: 0, valid: false };

  if (systolic >= 140 || diastolic >= 90) return { score: 4, valid: true };
  if (
    (systolic >= 130 && systolic <= 139) ||
    (diastolic >= 80 && diastolic <= 89)
  ) {
    return { score: 3, valid: true };
  }
  if (systolic >= 120 && systolic <= 129 && diastolic < 80) {
    return { score: 2, valid: true };
  }
  if (systolic < 120 && diastolic < 80) {
    return { score: 1, valid: true };
  }

  return { score: 0, valid: false };
}

function scoreTemperature(temp) {
  const value = toNumber(temp);
  if (value === null) return { score: 0, valid: false, fever: false };

  const fever = value >= 99.6;

  if (value > 101.0) return { score: 2, valid: true, fever };
  if (value >= 99.6) return { score: 1, valid: true, fever };

  return { score: 0, valid: true, fever: false };
}

function scoreAge(age) {
  const value = toNumber(age);
  if (value === null) return { score: 0, valid: false };

  if (value > 65) return { score: 2, valid: true };
  if (value >= 0) return { score: 1, valid: true };
  return { score: 0, valid: false };
}

function normalizePatientsResponse(json) {
  if (Array.isArray(json)) {
    return { patients: json, pagination: null };
  }

  if (json && Array.isArray(json.data)) {
    return { patients: json.data, pagination: json.pagination || null };
  }

  if (json && Array.isArray(json.patients)) {
    return { patients: json.patients, pagination: json.pagination || null };
  }

  if (json && json.data && Array.isArray(json.data.items)) {
    return {
      patients: json.data.items,
      pagination: json.pagination || json.data.pagination || null,
    };
  }

  return { patients: [], pagination: null };
}

async function fetchWithRetry(url, options, maxRetries = MAX_RETRIES) {
  let lastError;

  for (let attempt = 0; attempt <= maxRetries; attempt += 1) {
    try {
      const response = await fetch(url, options);

      if (response.ok) {
        return response;
      }

      const retryable = [429, 500, 502, 503, 504].includes(response.status);

      if (!retryable) {
        const text = await response.text().catch(() => "");
        throw new Error(`HTTP ${response.status}: ${text}`);
      }

      lastError = new Error(`Retryable HTTP ${response.status}`);
    } catch (error) {
      lastError = error;
    }

    if (attempt < maxRetries) {
      const backoff = Math.min(1000 * 2 ** attempt, 8000);
      const jitter = Math.floor(Math.random() * 300);
      await sleep(backoff + jitter);
    }
  }

  throw lastError;
}

async function fetchPatientsPage(page, limit = PAGE_LIMIT) {
  const url = new URL(`${BASE_URL}/patients`);
  url.searchParams.set("page", String(page));
  url.searchParams.set("limit", String(limit));

  const response = await fetchWithRetry(url.toString(), {
    method: "GET",
    headers: {
      "x-api-key": API_KEY,
      Accept: "application/json",
    },
  });

  const json = await response.json();
  return normalizePatientsResponse(json);
}

async function fetchAllPatients() {
  const all = [];
  let page = 1;
  let totalPages = null;

  while (true) {
    const { patients, pagination } = await fetchPatientsPage(page, PAGE_LIMIT);
    all.push(...patients);

    if (pagination) {
      const parsedTotalPages = toNumber(pagination.totalPages);
      const hasNext =
        typeof pagination.hasNext === "boolean"
          ? pagination.hasNext
          : page < (parsedTotalPages || page);

      totalPages = parsedTotalPages ?? totalPages;

      if (!hasNext) break;
    } else {
      if (!patients.length || patients.length < PAGE_LIMIT) break;
    }

    page += 1;
    await sleep(250);
  }

  const uniquePatients = new Map();
  for (const patient of all) {
    const patientId =
      typeof patient?.patient_id === "string" && patient.patient_id.trim()
        ? patient.patient_id.trim()
        : null;

    if (!patientId) continue;

    if (!uniquePatients.has(patientId)) {
      uniquePatients.set(patientId, patient);
    }
  }

  return {
    patients: [...uniquePatients.values()],
    rawPatientsFetched: all.length,
    uniquePatientsFetched: uniquePatients.size,
    totalPagesFetched: totalPages ?? page,
  };
}

function buildAssessmentResults(patients) {
  const highRisk = new Set();
  const fever = new Set();
  const dataQuality = new Set();

  function qualifiesForHighRisk({ bp, age, totalRisk, hasDataQualityIssue }) {
    if (hasDataQualityIssue) return false;
    if (totalRisk <= 4) return false;

    const hasHypertensionLevelBP = bp.valid && bp.score >= 3; // Stage 1 or Stage 2
    const isSeniorRisk = age.valid && age.score === 2; // age > 65

    return hasHypertensionLevelBP || isSeniorRisk;
  }

  for (const patient of patients) {
    const patientId =
      typeof patient?.patient_id === "string" && patient.patient_id.trim()
        ? patient.patient_id.trim()
        : null;

    if (!patientId) continue;

    const bp = scoreBloodPressure(patient.blood_pressure);
    const temp = scoreTemperature(patient.temperature);
    const age = scoreAge(patient.age);

    const totalRisk = bp.score + temp.score + age.score;
    const hasDataQualityIssue = !bp.valid || !temp.valid || !age.valid;
    const includedInHighRisk = qualifiesForHighRisk({
      bp,
      age,
      totalRisk,
      hasDataQualityIssue,
    });

    if (temp.fever) {
      fever.add(patientId);
    }

    if (hasDataQualityIssue) {
      dataQuality.add(patientId);
    }

    if (includedInHighRisk) {
      highRisk.add(patientId);
    }

    console.log({
      patient_id: patientId,
      bp_score: bp.score,
      bp_valid: bp.valid,
      temp_score: temp.score,
      temp_valid: temp.valid,
      age_score: age.score,
      age_valid: age.valid,
      totalRisk,
      fever: temp.fever,
      hasDataQualityIssue,
      includedInHighRisk,
    });

    if (totalRisk === 5 || (bp.score === 2 && temp.score === 2)) {
      console.log("Borderline detail:", {
        patient_id: patientId,
        raw_bp: patient.blood_pressure,
        raw_temp: patient.temperature,
        raw_age: patient.age,
        bp_score: bp.score,
        temp_score: temp.score,
        age_score: age.score,
        totalRisk,
      });
    }
  }

  const highRiskList = [...highRisk].sort();
  const feverList = [...fever].sort();
  const dataQualityList = [...dataQuality].sort();
  const overlap = highRiskList.filter((id) => dataQuality.has(id));

  console.log(
    "Unique patient count processed:",
    new Set(patients.map((p) => p.patient_id)).size,
  );
  console.log("High risk count:", highRiskList.length);
  console.log("High risk IDs:", highRiskList);
  console.log("Fever count:", feverList.length);
  console.log("Fever IDs:", feverList);
  console.log("Data quality count:", dataQualityList.length);
  console.log("Data quality IDs:", dataQualityList);
  console.log("High-risk + data-quality overlap:", overlap);

  return {
    high_risk_patients: highRiskList,
    fever_patients: feverList,
    data_quality_issues: dataQualityList,
  };
}

async function submitAssessment(results) {
  const response = await fetchWithRetry(`${BASE_URL}/submit-assessment`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "x-api-key": API_KEY,
      Accept: "application/json",
    },
    body: JSON.stringify(results),
  });

  return response.json();
}

async function main() {
  console.log("Fetching patient data...");
  const {
    patients,
    rawPatientsFetched,
    uniquePatientsFetched,
    totalPagesFetched,
  } = await fetchAllPatients();

  console.log(
    `Fetched ${rawPatientsFetched} raw patients across ${totalPagesFetched} page(s).`,
  );
  console.log(`Processing ${uniquePatientsFetched} unique patients.`);

  const results = buildAssessmentResults(patients);

  console.log("\nSubmission payload:");
  console.log(JSON.stringify(results, null, 2));

  if (process.env.SUBMIT === "true") {
    console.log("\nSubmitting assessment...");
    const submission = await submitAssessment(results);
    console.log(JSON.stringify(submission, null, 2));
  } else {
    console.log("\nSkipping submission. Set SUBMIT=true to submit.");
  }
}

main().catch((error) => {
  console.error("Assessment script failed:", error);
  process.exitCode = 1;
});
