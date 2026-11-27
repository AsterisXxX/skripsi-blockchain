// @vitest-environment jsdom

import {
  afterEach,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vitest";

import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";

import { MemoryRouter } from "react-router-dom";

const mocks = vi.hoisted(() => ({
  getVerifiedReferral: vi.fn(),
  decryptFHIR: vi.fn(),
  decryptVerifiedReferral: vi.fn(),
}));

vi.mock("../src/services/api.js", () => ({
  getVerifiedReferral: mocks.getVerifiedReferral,
}));

vi.mock("../src/services/cryptoService.js", () => ({
  decryptFHIR: mocks.decryptFHIR,
}));

vi.mock("../src/services/decryptVerifiedReferral.js", () => ({
  decryptVerifiedReferral: mocks.decryptVerifiedReferral,
}));

import Org2Dashboard from "../src/pages/Org2Dashboard.jsx";

const user = {
  role: "org2",
  userId: "synthetic-doctor-v2",
  institutionId: "synthetic-org2",
};

const privateKey = { type: "private" };

const fhir = {
  resourceType: "Bundle",
  type: "collection",
  entry: [
    {
      resource: {
        resourceType: "Patient",
        name: [{ text: "Synthetic M15 Patient" }],
      },
    },
  ],
};

function verified(version) {
  return {
    status: "integrity_verified",
    verified: true,
    referralId: "REF-M15-UI-001",
    ledgerHash: "a".repeat(64),
    calculatedHash: "a".repeat(64),
    payload: {
      version,
      documentHash: "a".repeat(64),
    },
  };
}

function view({
  key = privateKey,
  session = "session-001",
  registry = true,
} = {}) {
  return (
    <MemoryRouter>
      <Org2Dashboard
        receiverPrivateKey={key}
        user={user}
        registryMode={registry}
        sessionIdentity={session}
      />
    </MemoryRouter>
  );
}

function search() {
  fireEvent.change(
    screen.getByRole("textbox", {
      name: /Nomor Rujukan/i,
    }),
    {
      target: {
        value: "REF-M15-UI-001",
      },
    }
  );

  fireEvent.click(
    screen.getByRole("button", {
      name: /Cari & Buka Rujukan/i,
    })
  );
}

function deferred() {
  let resolve;

  const promise = new Promise(done => {
    resolve = done;
  });

  return { promise, resolve };
}

beforeEach(() => {
  vi.resetAllMocks();

  mocks.decryptFHIR.mockResolvedValue(fhir);
  mocks.decryptVerifiedReferral.mockResolvedValue(fhir);
});

afterEach(() => {
  cleanup();
});

describe("M15 Org2 dashboard version dispatch", () => {
  it("registry v2 calls the version-aware dispatcher", async () => {
    const evidence = verified(2);

    mocks.getVerifiedReferral.mockResolvedValue(evidence);

    render(view());
    search();

    await waitFor(() => {
      expect(
        mocks.decryptVerifiedReferral
      ).toHaveBeenCalledTimes(1);
    });

    expect(mocks.decryptVerifiedReferral).toHaveBeenCalledWith(
      user,
      evidence,
      { legacyPrivateKey: privateKey }
    );

    expect(mocks.decryptFHIR).not.toHaveBeenCalled();

    expect(
      await screen.findByText("Synthetic M15 Patient")
    ).toBeTruthy();
  });

  it("registry v1 preserves legacy decryption", async () => {
    const evidence = verified(1);

    mocks.getVerifiedReferral.mockResolvedValue(evidence);

    render(view());
    search();

    await waitFor(() => {
      expect(mocks.decryptFHIR).toHaveBeenCalledTimes(1);
    });

    expect(mocks.decryptFHIR).toHaveBeenCalledWith(
      evidence.payload,
      privateKey,
      evidence.ledgerHash
    );

    expect(
      mocks.decryptVerifiedReferral
    ).not.toHaveBeenCalled();
  });

  it("demo mode stays on the legacy path", async () => {
    mocks.getVerifiedReferral.mockResolvedValue(verified(1));

    render(view({ registry: false }));
    search();

    await waitFor(() => {
      expect(mocks.decryptFHIR).toHaveBeenCalledTimes(1);
    });

    expect(
      mocks.decryptVerifiedReferral
    ).not.toHaveBeenCalled();
  });

  it("missing historical key displays an error", async () => {
    mocks.getVerifiedReferral.mockResolvedValue(verified(2));

    mocks.decryptVerifiedReferral.mockRejectedValue(
      new Error(
        "Historical institutional private key unavailable"
      )
    );

    render(view());
    search();

    expect(
      await screen.findByRole("alert")
    ).toHaveProperty(
      "textContent",
      "Historical institutional private key unavailable"
    );

    expect(
      screen.queryByText("Ringkasan Rujukan FHIR R4")
    ).toBeNull();
  });

  it("session change discards late v2 decryption", async () => {
    const pending = deferred();

    mocks.getVerifiedReferral.mockResolvedValue(verified(2));
    mocks.decryptVerifiedReferral.mockReturnValue(
      pending.promise
    );

    const result = render(view({
      session: "session-A",
    }));

    search();

    await waitFor(() => {
      expect(
        mocks.decryptVerifiedReferral
      ).toHaveBeenCalledTimes(1);
    });

    // Same private key, different authenticated session.
    await act(async () => {
      result.rerender(view({
        session: "session-B",
      }));
    });

    await act(async () => {
      pending.resolve(fhir);
      await pending.promise;
    });

    expect(
      screen.queryByText("Synthetic M15 Patient")
    ).toBeNull();

    expect(
      screen.queryByText("Ringkasan Rujukan FHIR R4")
    ).toBeNull();
  });

  it("registry rejects unknown envelope version before decryption", async () => {
    mocks.getVerifiedReferral.mockResolvedValue(verified(99));

    render(view());
    search();

    const alert = await screen.findByRole("alert");

    expect(alert.textContent).toMatch(
      /Unsupported referral envelope version/
    );

    expect(mocks.decryptFHIR).not.toHaveBeenCalled();
    expect(
      mocks.decryptVerifiedReferral
    ).not.toHaveBeenCalled();
  });

  it("registry rejects absent envelope version before decryption", async () => {
    const evidence = verified(1);
    delete evidence.payload.version;

    mocks.getVerifiedReferral.mockResolvedValue(evidence);

    render(view());
    search();

    const alert = await screen.findByRole("alert");

    expect(alert.textContent).toMatch(
      /Unsupported referral envelope version/
    );

    expect(mocks.decryptFHIR).not.toHaveBeenCalled();
    expect(
      mocks.decryptVerifiedReferral
    ).not.toHaveBeenCalled();
  });

  it("demo rejects v2 instead of falling back to legacy", async () => {
    mocks.getVerifiedReferral.mockResolvedValue(verified(2));

    render(view({ registry: false }));
    search();

    const alert = await screen.findByRole("alert");

    expect(alert.textContent).toMatch(
      /Envelope v2 requires institutional registry mode/
    );

    expect(mocks.decryptFHIR).not.toHaveBeenCalled();
    expect(
      mocks.decryptVerifiedReferral
    ).not.toHaveBeenCalled();
  });

  it("missing active session key keeps search disabled", () => {
    render(view({ key: null }));

    const button = screen.getByRole("button", {
      name: /Cari & Buka Rujukan/i,
    });

    expect(button.disabled).toBe(true);

    expect(
      mocks.getVerifiedReferral
    ).not.toHaveBeenCalled();

    expect(
      mocks.decryptVerifiedReferral
    ).not.toHaveBeenCalled();
  });
});
