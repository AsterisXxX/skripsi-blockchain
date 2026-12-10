const API_URL = "/api";

// Production synthetic referral testing is disabled by default.
const syntheticReferralEnabled =
  import.meta.env.DEV ||
  import.meta.env.VITE_ENABLE_SYNTHETIC_REFERRALS === "true";

async function request(path, options = {}) {
  const response = await fetch(`${API_URL}${path}`, {
    ...options,
    credentials: "include",
    headers: {
      ...(options.body ? { "Content-Type": "application/json" } : {}),
      ...options.headers,
    },
  });

  const contentType =
    response.headers.get("content-type") || "";

  let result;

  if (contentType.includes("application/json")) {
    try {
      result = await response.json();
    } catch {
      throw new Error(
        "Respons JSON dari server tidak valid."
      );
    }
  } else {
    throw new Error(
      `Server mengembalikan respons non-JSON (HTTP ${response.status}). ` +
      "Periksa koneksi API dan endpoint backend."
    );
  }

  if (!response.ok) {
    const error = new Error(
      result?.error || `Request gagal: HTTP ${response.status}`,
    );
    error.status = response.status;
    error.data = result;
    throw error;
  }

  return result;
}

export async function checkBackend() {
  return request("/health");
}

export async function login(username, password) {
  return request("/auth/login", {
    method: "POST",
    body: JSON.stringify({ username, password }),
  });
}

export async function getSession() {
  return request("/auth/me");
}

export async function logout() {
  return request("/auth/logout", {
    method: "POST",
  });
}

export async function getReferralWriteCapabilities() {
  const result = await request("/referrals/capabilities", {
    cache: "no-store",
  });

  if (
    !result ||
    typeof result !== "object" ||
    Array.isArray(result) ||
    Object.keys(result).length !== 1 ||
    ![1, 2].includes(result.writeEnvelopeVersion)
  ) {
    throw new Error("Respons kebijakan envelope tidak valid.");
  }

  return result;
}

export async function getReferralDepartments() {
  const result = await request("/referral-departments");

  if (
    result.status !== "success" ||
    !Array.isArray(result.departments) ||
    !result.departments.every(
      (item) =>
        typeof item.id === "string" &&
        item.id.length > 0 &&
        typeof item.name === "string" &&
        item.name.trim().length > 0 &&
        item.institution_id === "org2"
    )
  ) {
    throw new Error("Respons daftar poli tujuan tidak valid.");
  }

  return result.departments;
}

export async function uploadReferral(referralId, payload, patientId, targetDepartmentId) {
  if (!syntheticReferralEnabled) {
    throw new Error("Upload MinIO hanya tersedia pada development lokal.");
  }

  return request("/referrals", {
    method: "POST",
    body: JSON.stringify({
        referralId,
        patientId,
        payload,
        targetDepartmentId,
      }),
  });
}

export async function getStoredReferral(referralId) {
  if (!import.meta.env.DEV) {
    throw new Error("Pengambilan MinIO hanya tersedia pada development lokal.");
  }

  return request(`/referrals/${encodeURIComponent(referralId)}`);
}

export async function verifyHybridReferral(referralId) {
  if (!import.meta.env.DEV) {
    throw new Error("Pengujian Fabric hanya tersedia pada development lokal.");
  }

  try {
    return await request(
      `/referrals/${encodeURIComponent(referralId)}/verified`,
    );
  } catch (error) {
    if (error.data?.status === "integrity_failed") {
      return error.data;
    }
    throw error;
  }
}

export async function getVerifiedReferral(referralId) {
  // Reading an existing referral is not synthetic submission.
  // Backend enforces Org2 authorization and integrity verification.
  let result;

  try {
    result = await request(
      `/referrals/${encodeURIComponent(referralId)}/verified`,
    );
  } catch (error) {
    if (error.data?.status === "integrity_failed") {
      throw new Error(
        "Integritas gagal! Hash ciphertext berbeda dari ledger Fabric.",
        { cause: error },
      );
    }
    throw error;
  }

  if (result.verified !== true || !result.payload) {
    throw new Error("Rujukan belum berhasil diverifikasi.");
  }

  return result;
}


/**
 * B02 — Read-only sender referral status.
 * Never retries POST or triggers reconciliation.
 */
export async function getReferralStatus(referralId) {
  return request(
    `/referrals/${encodeURIComponent(referralId)}/status`
  );
}
