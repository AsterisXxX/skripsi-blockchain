// @vitest-environment jsdom

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import Org1Dashboard from "../src/pages/Org1Dashboard.jsx";

const mocks = vi.hoisted(() => ({
  uploadReferral: vi.fn(),
  getReferralDepartments: vi.fn(),
  getReferralWriteCapabilities: vi.fn(),
  getReferralStatus: vi.fn(),
  encryptFHIR: vi.fn(),
  encryptFHIRV2: vi.fn(),
  convertToFHIR: vi.fn(),
}));

vi.mock("../src/services/api", () => ({
  uploadReferral: mocks.uploadReferral,
  getReferralDepartments: mocks.getReferralDepartments,
  getReferralWriteCapabilities: mocks.getReferralWriteCapabilities,
  getReferralStatus: mocks.getReferralStatus,
}));

vi.mock("../src/services/cryptoService", () => ({
  encryptFHIR: mocks.encryptFHIR,
}));

vi.mock("../src/services/cryptoServiceV2.js", () => ({
  encryptFHIRV2: mocks.encryptFHIRV2,
}));

vi.mock("../src/utils/fhirConverter", () => ({
  convertToFHIR: mocks.convertToFHIR,
}));

const payload = {
  ciphertext: "synthetic-only",
  documentHash: "synthetic-document-hash",
};

async function setup(departmentId = 'poli_umum_org2', receiverRegistryKey = null) {
  const onSend = vi.fn();

  const view = render(
    <MemoryRouter>
      <Org1Dashboard
        receiverPublicKey={{}}
        receiverRegistryKey={receiverRegistryKey}
        onSend={onSend}
        keyStatus={{ status: "ready" }}
      />
    </MemoryRouter>
  );

  await screen.findByRole("option", {
    name: "Poli Umum — Org2",
  });

  fireEvent.change(
    screen.getByLabelText("Unit layanan / poli tujuan"),
    { target: { value: departmentId } }
  );

  fireEvent.change(
    screen.getByPlaceholderText("REF-2026-001"),
    { target: { value: "REF-M13-UI-TEST" } }
  );

  fireEvent.change(
    screen.getByPlaceholderText("PAT-001"),
    { target: { value: "PAT-M13-TEST" } }
  );

  fireEvent.submit(view.container.querySelector("form"));

  return { onSend };
}

beforeEach(() => {
  vi.clearAllMocks();
  mocks.getReferralWriteCapabilities.mockResolvedValue({
    writeEnvelopeVersion: 1,
  });

  mocks.getReferralDepartments.mockResolvedValue([
    {
      id: "poli_anak_org2",
      name: "Poli Anak",
      institution_id: "org2",
    },
    {
      id: "poli_umum_org2",
      name: "Poli Umum",
      institution_id: "org2",
    },
  ]);

  mocks.convertToFHIR.mockImplementation((form) => ({
    resourceType: "Bundle",
    type: "collection",
    entry: [
      {
        resource: {
          resourceType: "Patient",
          identifier: [{
            system: "https://example.org/nexusmed/patient-id",
            value: form.patientId.trim(),
          }],
        },
      },
      {
        resource: {
          resourceType: "ServiceRequest",
          identifier: [{
            system: "https://example.org/nexusmed/referral-id",
            value: form.referralId.trim(),
          }],
        },
      },
    ],
  }));

  mocks.encryptFHIR.mockResolvedValue(payload);
  mocks.encryptFHIRV2.mockResolvedValue({
    ...payload,
    version: 2,
  });
});

afterEach(() => {
  cleanup();
});

describe("M13 Org1 referral submission safety", () => {
  for (const pendingStatus of [
    "pending_storage",
    "pending_ledger",
  ]) {
    it(`${pendingStatus} must not publish success`, async () => {
      mocks.uploadReferral.mockResolvedValue({
        status: pendingStatus,
        documentHash: payload.documentHash,
      });

      const { onSend } = await setup();

      const expectedMessage =
        pendingStatus === "pending_storage"
          ? /Penyimpanan ciphertext belum terkonfirmasi/
          : /Ciphertext tersimpan, tetapi ledger belum terkonfirmasi/;

      expect(
        await screen.findByText(expectedMessage)
      ).toBeTruthy();

      expect(onSend).not.toHaveBeenCalled();

      expect(mocks.uploadReferral).toHaveBeenCalledWith(
        "REF-M13-UI-TEST",
        payload,
        "PAT-M13-TEST",
        "poli_umum_org2"
      );
    });
  }

  it("HTTP 401 must not publish success", async () => {
    mocks.uploadReferral.mockRejectedValue(
      new Error("Sesi tidak valid.")
    );

    const { onSend } = await setup();

    expect(
      await screen.findByText("Sesi tidak valid.")
    ).toBeTruthy();

    expect(onSend).not.toHaveBeenCalled();
  });

  it("confirmed hybrid commit publishes success once", async () => {
    mocks.uploadReferral.mockResolvedValue({
      status: "stored_hybrid",
      documentHash: payload.documentHash,
    });

    const { onSend } = await setup();

    expect(
      await screen.findByText(
        /berhasil disimpan ke MinIO dan dicatat di Fabric/
      )
    ).toBeTruthy();

    expect(onSend).toHaveBeenCalledTimes(1);
    expect(onSend).toHaveBeenCalledWith(
      expect.objectContaining({
        referralId: "REF-M13-UI-TEST",
        documentHash: payload.documentHash,
      })
    );
  });
});

describe("M14 dynamic department destination", () => {
  it("Poli Anak selection is used for FHIR and upload", async () => {
    mocks.uploadReferral.mockResolvedValue({
      status: "stored_hybrid",
      documentHash: payload.documentHash,
    });

    await setup("poli_anak_org2");

    expect(
      await screen.findByText(
        /berhasil disimpan ke MinIO dan dicatat di Fabric/
      )
    ).toBeTruthy();

    expect(mocks.convertToFHIR).toHaveBeenCalledWith(
      expect.objectContaining({
        targetDepartmentId: "poli_anak_org2",
        targetUnit: "Poli Anak",
      })
    );

    expect(mocks.uploadReferral).toHaveBeenCalledWith(
      "REF-M13-UI-TEST",
      payload,
      "PAT-M13-TEST",
      "poli_anak_org2"
    );
  });
});

describe("M14 department discovery failure safety", () => {
  function renderOrg1() {
    return render(
      <MemoryRouter>
        <Org1Dashboard
          receiverPublicKey={{}}
          onSend={vi.fn()}
          keyStatus={{ status: "ready" }}
        />
      </MemoryRouter>
    );
  }

  it("blocks submission if department API fails", async () => {
    mocks.getReferralDepartments.mockRejectedValue(
      new Error("Synthetic network failure")
    );

    const view = renderOrg1();

    expect(
      await screen.findByText(/Gagal mengambil daftar poli/)
    ).toBeTruthy();

    const submit = screen.getByRole("button", {
      name: "Kirim Rujukan (Simulasi)",
    });

    expect(submit.disabled).toBe(true);

    fireEvent.submit(view.container.querySelector("form"));

    expect(mocks.encryptFHIR).not.toHaveBeenCalled();
    expect(mocks.uploadReferral).not.toHaveBeenCalled();
  });

  it("blocks submission when no active destinations exist", async () => {
    mocks.getReferralDepartments.mockResolvedValue([]);

    const view = renderOrg1();

    expect(
      await screen.findByText(
        /Tidak ada poli tujuan yang tersedia/
      )
    ).toBeTruthy();

    const submit = screen.getByRole("button", {
      name: "Kirim Rujukan (Simulasi)",
    });

    expect(submit.disabled).toBe(true);

    fireEvent.submit(view.container.querySelector("form"));

    expect(mocks.encryptFHIR).not.toHaveBeenCalled();
    expect(mocks.uploadReferral).not.toHaveBeenCalled();
  });
});

describe("IC-02B FHIR pre-encryption boundary", () => {
  for (const [name, entryIndex] of [
    ["patient identifier mismatch", 0],
    ["referral identifier mismatch", 1],
  ]) {
    it(`${name} blocks encryption and HTTP submission`, async () => {
      const original = mocks.convertToFHIR.getMockImplementation();

      mocks.convertToFHIR.mockImplementationOnce((form) => {
        const bundle = original(form);
        bundle.entry[entryIndex].resource.identifier[0].value =
          "TAMPERED_IDENTIFIER";
        return bundle;
      });

      const { onSend } = await setup();

      const alert = await screen.findByRole("alert");
      expect(alert.textContent).toBe(
        "FHIR_REFERRAL_CONTEXT_MISMATCH"
      );

      expect(mocks.convertToFHIR).toHaveBeenCalledOnce();
      expect(mocks.encryptFHIR).not.toHaveBeenCalled();
      expect(mocks.uploadReferral).not.toHaveBeenCalled();
      expect(onSend).not.toHaveBeenCalled();
    });
  }
});

describe("IC-02C registry-backed V2 sender boundary", () => {
  const registryKey = {
    mode: "registry",
    role: "org1",
    institutionId: "org2",
    keyId: "org2_key_1",
    version: 1,
    fingerprint: "a".repeat(64),
    publicKeyJwk: {
      kty: "EC",
      crv: "P-256",
      x: "A".repeat(43),
      y: "B".repeat(43),
    },
  };

  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it("routes registry-backed submission through V2 only", async () => {
    vi.stubEnv("VITE_REFERRAL_ENVELOPE_VERSION", "2");
    mocks.getReferralWriteCapabilities.mockResolvedValue({
      writeEnvelopeVersion: 2,
    });

    mocks.uploadReferral.mockResolvedValue({
      status: "committed",
      documentHash: payload.documentHash,
    });

    await setup("poli_umum_org2", registryKey);

    await vi.waitFor(() => {
      expect(mocks.uploadReferral).toHaveBeenCalledOnce();
    });

    expect(mocks.encryptFHIR).not.toHaveBeenCalled();

    expect(mocks.encryptFHIRV2).toHaveBeenCalledOnce();

    const [, suppliedJwk, suppliedIdentity] =
      mocks.encryptFHIRV2.mock.calls[0];

    expect(suppliedJwk).toEqual(registryKey.publicKeyJwk);
    expect(suppliedIdentity).toEqual({
      institutionId: "org2",
      keyId: "org2_key_1",
      version: 1,
      fingerprint: "a".repeat(64),
    });

    expect(mocks.uploadReferral.mock.calls[0][1].version).toBe(2);
  });

  it("rejects missing registry before encryption and POST", async () => {
    vi.stubEnv("VITE_REFERRAL_ENVELOPE_VERSION", "2");
    mocks.getReferralWriteCapabilities.mockResolvedValue({
      writeEnvelopeVersion: 2,
    });

    await setup();

    const alert = await screen.findByRole("alert");

    expect(alert.textContent).toMatch(
      /Envelope V2 membutuhkan kunci Org2 dari registry/
    );

    expect(mocks.encryptFHIR).not.toHaveBeenCalled();
    expect(mocks.encryptFHIRV2).not.toHaveBeenCalled();
    expect(mocks.uploadReferral).not.toHaveBeenCalled();
  });

  it("does not POST when V2 encryption rejects fingerprint", async () => {
    vi.stubEnv("VITE_REFERRAL_ENVELOPE_VERSION", "2");
    mocks.getReferralWriteCapabilities.mockResolvedValue({
      writeEnvelopeVersion: 2,
    });

    mocks.encryptFHIRV2.mockRejectedValueOnce(
      new Error("Receiver public key fingerprint mismatch")
    );

    await setup("poli_umum_org2", registryKey);

    const alert = await screen.findByRole("alert");

    expect(alert.textContent).toMatch(/fingerprint mismatch/);
    expect(mocks.encryptFHIRV2).toHaveBeenCalledOnce();
    expect(mocks.encryptFHIR).not.toHaveBeenCalled();
    expect(mocks.uploadReferral).not.toHaveBeenCalled();
  });
});

describe("IC-02D pre-encryption capability guard", () => {
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it("rejects a V1 frontend when the backend requires V2", async () => {
    mocks.getReferralWriteCapabilities.mockResolvedValueOnce({
      writeEnvelopeVersion: 2,
    });

    await setup();

    const alert = await screen.findByRole("alert");

    expect(alert.textContent).toMatch(
      /Versi envelope frontend tidak cocok/
    );

    expect(mocks.getReferralWriteCapabilities).toHaveBeenCalledOnce();
    expect(mocks.encryptFHIR).not.toHaveBeenCalled();
    expect(mocks.encryptFHIRV2).not.toHaveBeenCalled();
    expect(mocks.uploadReferral).not.toHaveBeenCalled();
  });

  it("rejects unavailable policy before encryption and POST", async () => {
    mocks.getReferralWriteCapabilities.mockRejectedValueOnce(
      new Error("Kebijakan penerimaan rujukan tidak tersedia.")
    );

    await setup();

    const alert = await screen.findByRole("alert");

    expect(alert.textContent).toMatch(
      /Kebijakan penerimaan rujukan tidak tersedia/
    );

    expect(mocks.encryptFHIR).not.toHaveBeenCalled();
    expect(mocks.encryptFHIRV2).not.toHaveBeenCalled();
    expect(mocks.uploadReferral).not.toHaveBeenCalled();
  });

  it("rejects invalid capability response before encryption", async () => {
    mocks.getReferralWriteCapabilities.mockRejectedValueOnce(
      new Error("Respons kebijakan envelope tidak valid.")
    );

    await setup();

    const alert = await screen.findByRole("alert");

    expect(alert.textContent).toMatch(
      /Respons kebijakan envelope tidak valid/
    );

    expect(mocks.encryptFHIR).not.toHaveBeenCalled();
    expect(mocks.encryptFHIRV2).not.toHaveBeenCalled();
    expect(mocks.uploadReferral).not.toHaveBeenCalled();
  });
});
