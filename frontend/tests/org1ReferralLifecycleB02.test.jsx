// @vitest-environment jsdom

import {
  afterEach, beforeEach, describe, expect, it, vi,
} from "vitest";
import {
  cleanup, fireEvent, render, screen, waitFor,
} from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";

const mocks = vi.hoisted(() => ({
  uploadReferral: vi.fn(),
  getReferralStatus: vi.fn(),
  getReferralDepartments: vi.fn(),
  getReferralWriteCapabilities: vi.fn(),
  encryptFHIR: vi.fn(),
  convertToFHIR: vi.fn(),
}));

vi.mock("../src/services/api", () => ({
  uploadReferral: mocks.uploadReferral,
  getReferralStatus: mocks.getReferralStatus,
  getReferralDepartments: mocks.getReferralDepartments,
  getReferralWriteCapabilities: mocks.getReferralWriteCapabilities,
}));

vi.mock("../src/services/cryptoService", () => ({
  encryptFHIR: mocks.encryptFHIR,
}));

vi.mock("../src/utils/fhirConverter", () => ({
  convertToFHIR: mocks.convertToFHIR,
}));

// Enable only the synthetic test path.
vi.stubEnv("VITE_ENABLE_SYNTHETIC_REFERRALS", "true");

const { default: Org1Dashboard } = await import(
  "../src/pages/Org1Dashboard.jsx"
);

const REF_ID = "B02_REF_001";
const HASH = "a".repeat(64);
const TXID = "b".repeat(64);

const payload = {
  version: 1,
  ciphertext: "synthetic-ciphertext",
  documentHash: HASH,
};

function mount(onSend = vi.fn()) {
  const view = render(
    <MemoryRouter>
      <Org1Dashboard
        receiverPublicKey={{ kty: "EC" }}
        onSend={onSend}
        keyStatus="Kunci siap"
      />
    </MemoryRouter>
  );

  return { ...view, onSend };
}

async function submitReferral() {
  await screen.findByRole("option", {
    name: /Poli Umum/,
  });

  fireEvent.change(
    screen.getByPlaceholderText("REF-2026-001"),
    { target: { value: REF_ID } },
  );

  fireEvent.change(
    screen.getByPlaceholderText("PAT-001"),
    { target: { value: "PAT-B02-TEST" } },
  );

  fireEvent.change(
    screen.getByLabelText(/Unit layanan \/ poli tujuan/),
    { target: { value: "poli_umum_org2" } },
  );

  await waitFor(() => {
    expect(
      screen.getByRole("button", {
        name: /Kirim Rujukan/,
      }).disabled
    ).toBe(false);
  });

  fireEvent.submit(
    screen.getByRole("button", {
      name: /Kirim Rujukan/,
    }).closest("form")
  );
}

beforeEach(() => {
  vi.clearAllMocks();
  mocks.getReferralWriteCapabilities.mockResolvedValue({
    writeEnvelopeVersion: 1,
  });

  mocks.getReferralDepartments.mockResolvedValue([
    {
      id: "poli_umum_org2",
      name: "Poli Umum",
      institution_id: "org2",
    },
  ]);

  mocks.encryptFHIR.mockResolvedValue(payload);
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
});

afterEach(() => {
  cleanup();
});

describe("B02 referral lifecycle acceptance", () => {
  it("pending_evidence never publishes local success", async () => {
    mocks.uploadReferral.mockResolvedValue({
      status: "pending_evidence",
      documentHash: HASH,
    });

    const { onSend } = mount();
    await submitReferral();

    expect(
      await screen.findByText(
        /Bukti finality Fabric belum terverifikasi/
      )
    ).toBeTruthy();

    expect(onSend).not.toHaveBeenCalled();
    expect(mocks.uploadReferral).toHaveBeenCalledTimes(1);

    expect(
      screen.getByRole("button", {
        name: /Kirim Rujukan/,
      }).disabled
    ).toBe(true);
  });

  it("network failure preserves recovery and prevents resubmit", async () => {
    mocks.uploadReferral.mockRejectedValue(
      new TypeError("Failed to fetch")
    );

    const { onSend } = mount();
    await submitReferral();

    expect(
      await screen.findByText(
        /Respons pengiriman tidak dapat dipastikan/
      )
    ).toBeTruthy();

    expect(
      screen.getByRole("button", {
        name: /Kirim Rujukan/,
      }).disabled
    ).toBe(true);

    expect(onSend).not.toHaveBeenCalled();
    expect(mocks.uploadReferral).toHaveBeenCalledTimes(1);
  });

  it.each([
    {
      name: "hash mismatch",
      response: {
        status: "stored_hybrid",
        documentHash: "c".repeat(64),
      },
    },
    {
      name: "unknown POST status",
      response: {
        status: "unexpected_status",
        documentHash: HASH,
      },
    },
  ])("$name keeps the referral in recovery", async ({ response }) => {
    mocks.uploadReferral.mockResolvedValue(response);

    const { onSend } = mount();
    await submitReferral();

    await waitFor(() => {
      expect(
        screen.getByRole("button", {
          name: /Kirim Rujukan/,
        }).disabled
      ).toBe(true);
    });

    expect(onSend).not.toHaveBeenCalled();
    expect(mocks.uploadReferral).toHaveBeenCalledTimes(1);

    expect(
      screen.getByRole("button", {
        name: "Cek Status Rujukan",
      })
    ).toBeTruthy();
  });

  it("manual GET pending does not submit again", async () => {
    mocks.uploadReferral.mockResolvedValue({
      status: "pending_evidence",
      documentHash: HASH,
    });

    mocks.getReferralStatus.mockResolvedValue({
      referralId: REF_ID,
      status: "pending_ledger",
    });

    const { onSend } = mount();
    await submitReferral();

    await screen.findByText(
      /Bukti finality Fabric belum terverifikasi/
    );

    fireEvent.click(
      screen.getByRole("button", {
        name: "Cek Status Rujukan",
      })
    );

    expect(
      await screen.findByText(
        /Belum committed; jangan kirim ulang/
      )
    ).toBeTruthy();

    expect(mocks.getReferralStatus).toHaveBeenCalledWith(REF_ID);
    expect(mocks.uploadReferral).toHaveBeenCalledTimes(1);
    expect(onSend).not.toHaveBeenCalled();
  });

  it("committed GET confirms registry without invoking onSend", async () => {
    mocks.uploadReferral.mockResolvedValue({
      status: "pending_evidence",
      documentHash: HASH,
    });

    mocks.getReferralStatus.mockResolvedValue({
      referralId: REF_ID,
      status: "committed",
      transactionId: TXID,
    });

    const { onSend } = mount();
    await submitReferral();

    await screen.findByText(
      /Bukti finality Fabric belum terverifikasi/
    );

    fireEvent.click(
      screen.getByRole("button", {
        name: "Cek Status Rujukan",
      })
    );

    expect(
      await screen.findByText(
        /Finality registry sudah terkonfirmasi/
      )
    ).toBeTruthy();

    expect(screen.getByText(new RegExp(TXID))).toBeTruthy();
    expect(onSend).not.toHaveBeenCalled();
    expect(mocks.uploadReferral).toHaveBeenCalledTimes(1);
  });

  it("after remount, old ID can be checked without POST", async () => {
    mocks.getReferralStatus.mockResolvedValue({
      referralId: REF_ID,
      status: "pending_ledger",
    });

    const first = mount();
    first.unmount();

    mount();

    fireEvent.change(
      screen.getByPlaceholderText("Contoh: REF-2026-001"),
      { target: { value: REF_ID } },
    );

    fireEvent.click(
      screen.getByRole("button", {
        name: "Cek Status Rujukan",
      })
    );

    expect(
      await screen.findByText(
        /Belum committed; jangan kirim ulang/
      )
    ).toBeTruthy();

    expect(mocks.getReferralStatus).toHaveBeenCalledWith(REF_ID);
    expect(mocks.uploadReferral).not.toHaveBeenCalled();
  });
});
