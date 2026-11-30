import { useEffect, useState } from "react";
import { Link } from "react-router-dom";
import { convertToFHIR } from "../utils/fhirConverter";
import { encryptFHIR } from "../services/cryptoService";
import { encryptFHIRV2 } from "../services/cryptoServiceV2.js";
import { validateFHIRReferralContextV3 } from "../services/validateFHIRReferralContextV3.js";
import {
  getReferralWriteCapabilities,
  getReferralDepartments,
  uploadReferral,
  getReferralStatus,
} from "../services/api";

const syntheticReferralEnabled =
  import.meta.env.DEV ||
  import.meta.env.VITE_ENABLE_SYNTHETIC_REFERRALS === "true";

const initial = {
  referralId: "",
  patientId: "",
  patientName: "",
  senderHospital: "Org1 - FKTP",
  receiverHospital: "Org2 - FKRTL",
  targetUnit: "",
  targetDepartmentId: "",
  diagnosis: "",
  complaints: "",
  examination: "",
  treatment: "",
  priority: "routine",
  reason: "",
  consentConfirmed: false,
};

export default function Org1Dashboard({
  receiverPublicKey,
  receiverRegistryKey = null,
  onSend,
  keyStatus,
}) {
  const [form, setForm] = useState(initial);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState("");
  const [error, setError] = useState("");
  const [pendingReferral, setPendingReferral] = useState(null);
  const [statusBusy, setStatusBusy] = useState(false);
  const [statusMessage, setStatusMessage] = useState("");
  const [recoveryId, setRecoveryId] = useState("");
  const [departments, setDepartments] = useState([]);
  const [departmentsLoading, setDepartmentsLoading] = useState(true);
  const [departmentsError, setDepartmentsError] = useState("");

  useEffect(() => {
    let active = true;

    async function loadDepartments() {
      try {
        const available = await getReferralDepartments();

        if (!active) return;

        setDepartments(available);

        if (available.length === 0) {
          setDepartmentsError("Tidak ada poli tujuan yang tersedia.");
          return;
        }

        setForm((previous) => {
          const selected = available.find(
            (item) => item.id === previous.targetDepartmentId
          );

          return {
            ...previous,
            targetDepartmentId: selected?.id ?? "",
            targetUnit: selected?.name ?? "",
          };
        });
      } catch {
        if (active) {
          setDepartmentsError(
            "Gagal mengambil daftar poli. Muat ulang halaman untuk mencoba lagi."
          );
        }
      } finally {
        if (active) setDepartmentsLoading(false);
      }
    }

    loadDepartments();

    return () => {
      active = false;
    };
  }, []);

  function update(field, value) {
    setForm((prev) => ({ ...prev, [field]: value }));
    setMessage("");
    setError("");
  }

  function holdUnconfirmedReferral(referralId, documentHash, reason) {
    setPendingReferral({ referralId, documentHash });
    setRecoveryId(referralId);
    setStatusMessage(
      `${reason} ID: ${referralId}. ` +
      "Jangan kirim ulang sebelum rekonsiliasi."
    );
  }

  async function handleSubmit(event) {
    event.preventDefault();
    setMessage("");
    setError("");
    if (pendingReferral) {
      setError(
        `Rujukan ${pendingReferral.referralId} belum dikonfirmasi. ` +
        "Periksa statusnya sebelum melakukan pengiriman lain."
      );
      return;
    }

    setBusy(true);
    try {
      if (!receiverPublicKey) throw new Error("Kunci publik Org2 belum siap.");

      const selectedDepartment = departments.find(
        (item) => item.id === form.targetDepartmentId
      );

      if (
        departmentsLoading ||
        departmentsError ||
        !selectedDepartment ||
        form.targetUnit !== selectedDepartment.name
      ) {
        throw new Error("Poli tujuan belum valid. Muat ulang halaman.");
      }
      const fhir = convertToFHIR(form);
      const referralId = form.referralId.trim();

      // Validate synthetic FHIR identifiers before encryption.
      // This is consistency validation, not authorization or AAD binding.
      validateFHIRReferralContextV3(fhir, {
        referralId,
        patientId: form.patientId.trim(),
        senderInstitutionId: "org1",
        receiverInstitutionId: "org2",
        targetDepartmentId: selectedDepartment.id,
      });

      const requestedVersion =
        import.meta.env.VITE_REFERRAL_ENVELOPE_VERSION ?? "1";

      if (!["1", "2"].includes(requestedVersion)) {
        throw new Error("Konfigurasi versi envelope tidak valid.");
      }

      // IC-02D: fail closed before encryption and before POST.
      // The backend remains authoritative during POST preflight.
      const capabilities = await getReferralWriteCapabilities();

      if (
        capabilities.writeEnvelopeVersion !==
        Number(requestedVersion)
      ) {
        throw new Error(
          "Versi envelope frontend tidak cocok dengan kebijakan server."
        );
      }

      let payload;

      if (requestedVersion === "2") {
        if (
          receiverRegistryKey?.mode !== "registry" ||
          receiverRegistryKey.role !== "org1" ||
          receiverRegistryKey.institutionId !== "org2" ||
          !receiverRegistryKey.publicKeyJwk
        ) {
          throw new Error(
            "Envelope V2 membutuhkan kunci Org2 dari registry."
          );
        }

        const receiverIdentity = {
          institutionId: receiverRegistryKey.institutionId,
          keyId: receiverRegistryKey.keyId,
          version: receiverRegistryKey.version,
          fingerprint: receiverRegistryKey.fingerprint,
        };

        payload = await encryptFHIRV2(
          fhir,
          receiverRegistryKey.publicKeyJwk,
          receiverIdentity,
        );
      } else {
        payload = await encryptFHIR(fhir, receiverPublicKey);
      }
      // Upload only when synthetic referral testing is enabled.
      if (syntheticReferralEnabled) {
        let result;

        try {
          result = await uploadReferral(
            referralId,
            payload,
            form.patientId.trim(),
            form.targetDepartmentId,
          );
        } catch (submissionError) {
          // Once POST has been attempted, its outcome may
          // be unknown even if the browser sees an error.
          setPendingReferral({
            referralId,
            documentHash: payload.documentHash,
          });
          setRecoveryId(referralId);
          setStatusMessage(
            `Status pengiriman ${referralId} belum diketahui. ` +
            "Periksa status sebelum mengambil tindakan lain."
          );

          if (
            submissionError.status === 401 ||
            submissionError.message === "Sesi tidak valid."
          ) {
            throw new Error("Sesi tidak valid.", {
              cause: submissionError,
            });
          }

          throw new Error(
            "Respons pengiriman tidak dapat dipastikan. " +
            "Jangan mengirim ulang, termasuk dengan ID baru. " +
            `Periksa status rujukan ${referralId}.`,
            { cause: submissionError },
          );
        }
        if (result.documentHash !== payload.documentHash) {
          holdUnconfirmedReferral(
            referralId,
            payload.documentHash,
            "Hash respons server tidak sesuai."
          );

          throw new Error(
            "Hash respons server tidak sesuai. " +
            "Status transaksi belum dapat dipastikan. " +
            "Jangan kirim ulang; periksa ID rujukan."
          );
        }
        const pendingStatuses = [
          "pending_storage",
          "pending_ledger",
          "pending_evidence",
          "pending_review",
        ];

        if (pendingStatuses.includes(result.status)) {
          setPendingReferral({
            referralId,
            documentHash: payload.documentHash,
          });
          setRecoveryId(referralId);

          const pendingDescriptions = {
            pending_storage:
              "Penyimpanan ciphertext belum terkonfirmasi.",
            pending_ledger:
              "Ciphertext tersimpan, tetapi ledger belum terkonfirmasi.",
            pending_evidence:
              "Bukti finality Fabric belum terverifikasi.",
            pending_review:
              "Transaksi memerlukan rekonsiliasi.",
          };

          setStatusMessage(
            pendingDescriptions[result.status] +
            ` ID: ${referralId}. Jangan kirim ulang.`
          );

          setMessage(
            "Status belum committed. Jangan kirim ulang. " +
            "Gunakan tombol Cek Status Rujukan."
          );

          // Do not invoke onSend or clear the form for pending.
          return;
        }

        if (result.status !== "stored_hybrid") {
          holdUnconfirmedReferral(
            referralId,
            payload.documentHash,
            "Status submission tidak dikenali."
          );

          throw new Error(
            "Status submission tidak dikenali. " +
            "Jangan mengirim ulang sebelum memeriksa transaksi."
          );
        }
      }
      onSend({
        referralId,
        payload,
        documentHash: payload.documentHash,
        createdAt: new Date().toISOString(),
      });
      setMessage(
        syntheticReferralEnabled
          ? `Rujukan ${referralId} berhasil disimpan ke MinIO dan dicatat di Fabric.`
          : `Rujukan ${referralId} berhasil dienkripsi dalam sesi demo browser.`,
      );
      setForm({
        ...initial,
        targetDepartmentId: selectedDepartment.id,
        targetUnit: selectedDepartment.name,
      });
    } catch (e) {
      setError(e.message);
    } finally {
      setBusy(false);
    }
  }

  async function handleCheckStatus() {
    if (statusBusy) return;

    const referralId = (
      pendingReferral?.referralId || recoveryId
    ).trim();

    if (!/^[A-Za-z0-9_-]{1,80}$/.test(referralId)) {
      setError("Masukkan ID rujukan yang valid.");
      return;
    }

    setStatusBusy(true);
    setError("");

    try {
      const result = await getReferralStatus(referralId);

      if (result.referralId !== referralId) {
        throw new Error("ID respons status tidak sesuai.");
      }

      if (result.status === "committed") {
        if (
          typeof result.transactionId !== "string" ||
          !/^[a-fA-F0-9]{64}$/.test(result.transactionId)
        ) {
          throw new Error("TxID committed tidak valid.");
        }

        setStatusMessage(
          `Rujukan ${result.referralId} sudah committed. ` +
          `TxID: ${result.transactionId}`
        );

        setMessage("Finality registry sudah terkonfirmasi.");
        setPendingReferral(null);

        // Deliberately do not call onSend here:
        // the original encrypted payload is not persisted
        // in a verified client-side delivery contract.
        return;
      }

      if (
        result.status === "pending_storage" ||
        result.status === "pending_ledger"
      ) {
        setStatusMessage(
          `Rujukan ${result.referralId}: ${result.status}. ` +
          "Belum committed; jangan kirim ulang."
        );
        return;
      }

      throw new Error("Status registry tidak dikenali.");
    } catch (e) {
      setError(
        `Pemeriksaan status belum berhasil: ${e.message}. ` +
        "Jangan melakukan pengiriman ulang otomatis."
      );
    } finally {
      setStatusBusy(false);
    }
  }

  function input(label, field, placeholder = "", multiline = false) {
    return (
      <label key={field}>
        {label}
        {multiline ? (
          <textarea
            required
            rows={3}
            value={form[field]}
            placeholder={placeholder}
            onChange={(e) => update(field, e.target.value)}
          />
        ) : (
          <input
            required
            value={form[field]}
            placeholder={placeholder}
            onChange={(e) => update(field, e.target.value)}
          />
        )}
      </label>
    );
  }

  return (
    <section className="panel">
      <Link to="/" className="back-link">
        ← Kembali ke Beranda
      </Link>
      <h2>Buat Rujukan Pasien</h2>
      <p className="muted">
        Simulasi rujukan vertikal FKTP → FKRTL, rawat jalan non-gawat-darurat.
        Data sintetis dikonversi ke HL7 FHIR R4 dan dienkripsi di browser.
      </p>
      <form className="referral-form" onSubmit={handleSubmit}>
        <h3>Identitas Pasien — Simulasi</h3>
        {input("Nomor pasien (dummy)", "patientId", "PAT-001")}
        {input("Nama pasien (dummy)", "patientName", "Pasien Simulasi")}
        <h3>Tujuan Rujukan</h3>
        {input("Nomor rujukan", "referralId", "REF-2026-001")}
        <label>
          Faskes pengirim <input value={form.senderHospital} readOnly />
        </label>
        <label>
          Faskes penerima <input value={form.receiverHospital} readOnly />
        </label>
        <label>
          Unit layanan / poli tujuan
          <select
            value={form.targetDepartmentId}
            required
            disabled={busy || departmentsLoading || departments.length === 0}
            onChange={(event) => {
              const selected = departments.find(
                (item) => item.id === event.target.value
              );

              if (!selected) return;

              setForm((previous) => ({
                ...previous,
                targetDepartmentId: selected.id,
                targetUnit: selected.name,
              }));

              setMessage("");
              setError("");
            }}
          >
            <option value="">
              {departmentsLoading
                ? "Memuat daftar poli..."
                : departments.length === 0
                  ? "Tidak ada poli tersedia"
                  : "Pilih poli tujuan"}
            </option>
            {departments.map((department) => (
              <option key={department.id} value={department.id}>
                {department.name} — Org2
              </option>
            ))}
          </select>
          {departmentsError && (
            <span role="alert" className="error">
              {departmentsError}
            </span>
          )}
        </label>
        <h3>Informasi Klinis (Data Sintetis)</h3>
        {input(
          "Diagnosis kerja / dugaan diagnosis",
          "diagnosis",
          "Hipertensi (simulasi)",
        )}
        {input(
          "Keluhan utama",
          "complaints",
          "Keluhan sejak tiga hari lalu (simulasi)",
          true,
        )}
        {input(
          "Temuan pemeriksaan",
          "examination",
          "Ringkasan pemeriksaan (simulasi)",
          true,
        )}
        {input(
          "Tindakan yang sudah diberikan",
          "treatment",
          "Pemeriksaan fisik awal (simulasi)",
          true,
        )}
        <h3>Permintaan Rujukan</h3>
        <label>
          Prioritas
          <select
            value={form.priority}
            onChange={(e) => update("priority", e.target.value)}
          >
            <option value="routine">Biasa</option>
            <option value="urgent">Mendesak (bukan alur IGD)</option>
          </select>
        </label>
        {input(
          "Alasan rujukan",
          "reason",
          "Memerlukan evaluasi dokter spesialis",
          true,
        )}
        <label
          style={{ display: "flex", alignItems: "flex-start", gap: "0.75rem" }}
        >
          <input
            type="checkbox"
            checked={form.consentConfirmed}
            onChange={(e) => update("consentConfirmed", e.target.checked)}
            style={{ width: "auto", marginTop: "0.25rem" }}
          />
          Saya mengonfirmasi bahwa persetujuan rujukan pada skenario simulasi
          telah dipenuhi.
        </label>
        <p className="muted small-note">
          Checkbox ini bukan bukti informed consent klinis dan tidak disimpan
          sebagai resource FHIR Consent.
        </p>
        <button type="submit" disabled={
            busy ||
            Boolean(pendingReferral) ||
            !receiverPublicKey ||
            departmentsLoading ||
            Boolean(departmentsError) ||
            departments.length === 0 ||
            !departments.some(
              (item) => item.id === form.targetDepartmentId
            )
          }>
          {busy ? "Mengenkripsi & menyimpan..." : "Kirim Rujukan (Simulasi)"}
        </button>
      </form>
      {!receiverPublicKey && (
        <p className="muted" role="status">
          {keyStatus}
        </p>
      )}
      {syntheticReferralEnabled && (
        <div className="result">
          <label>
            Periksa status rujukan berdasarkan ID
            <input
              value={pendingReferral?.referralId ?? recoveryId}
              readOnly={Boolean(pendingReferral)}
              maxLength={80}
              placeholder="Contoh: REF-2026-001"
              onChange={(event) => setRecoveryId(event.target.value)}
            />
          </label>
          <button
            type="button"
            disabled={
              statusBusy ||
              !(pendingReferral?.referralId || recoveryId.trim())
            }
            onClick={handleCheckStatus}
          >
            {statusBusy
              ? "Memeriksa status..."
              : "Cek Status Rujukan"}
          </button>
          <p className="muted small-note">
            Pemeriksaan ini hanya membaca registry.
            Status tidak ditemukan bukan bukti bahwa
            pengiriman sebelumnya aman untuk diulang.
          </p>
        </div>
      )}
      {pendingReferral && (
        <div className="result" role="status">
          <p>
            Rujukan {pendingReferral.referralId} belum committed.
          </p>
        </div>
      )}
      {statusMessage && (
        <p className="muted" role="status">{statusMessage}</p>
      )}
      {message && (
        <div
          className={pendingReferral ? "result" : "result success-note"}
          role="status"
        >
          {message}
        </div>
      )}
      {error && (
        <div className="result error" role="alert">
          {error}
        </div>
      )}
      <p className="muted small-note">
        Formulir ini digunakan untuk pengujian dengan data sintetis.
        Saat pengiriman hybrid diaktifkan, ciphertext disimpan ke MinIO
        dan hash rujukan dicatat serta diverifikasi melalui Fabric.
      </p>
    </section>
  );
}
