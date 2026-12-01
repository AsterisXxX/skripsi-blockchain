import {
  afterEach,
  describe,
  expect,
  it,
  vi,
} from "vitest";

import {
  getReferralWriteCapabilities,
} from "../src/services/api.js";

function response(body, status = 200) {
  return {
    ok: status >= 200 && status < 300,
    status,
    json: async () => body,
  };
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("IC-02D frontend capability API contract", () => {
  it.each([1, 2])("accepts envelope version %i", async (version) => {
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue(
        response({ writeEnvelopeVersion: version })
      )
    );

    await expect(
      getReferralWriteCapabilities()
    ).resolves.toEqual({
      writeEnvelopeVersion: version,
    });
  });

  it("uses authenticated no-store request", async () => {
    const fetchMock = vi.fn().mockResolvedValue(
      response({ writeEnvelopeVersion: 2 })
    );

    vi.stubGlobal("fetch", fetchMock);

    await getReferralWriteCapabilities();

    expect(fetchMock).toHaveBeenCalledOnce();
    expect(fetchMock).toHaveBeenCalledWith(
      "/api/referrals/capabilities",
      expect.objectContaining({
        credentials: "include",
        cache: "no-store",
      })
    );
  });

  it("rejects unsupported envelope version", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue(
        response({ writeEnvelopeVersion: 3 })
      )
    );

    await expect(
      getReferralWriteCapabilities()
    ).rejects.toThrow(
      "Respons kebijakan envelope tidak valid."
    );
  });

  it("rejects malformed responses", async () => {
    for (const body of [
      null,
      {},
      [],
      { writeEnvelopeVersion: "2" },
      { writeEnvelopeVersion: 2, debug: true },
    ]) {
      vi.stubGlobal(
        "fetch",
        vi.fn().mockResolvedValue(response(body))
      );

      await expect(
        getReferralWriteCapabilities()
      ).rejects.toThrow(
        "Respons kebijakan envelope tidak valid."
      );
    }
  });

  it("rejects HTTP failure", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue(
        response(
          {
            error: "Kebijakan penerimaan rujukan tidak tersedia.",
          },
          503
        )
      )
    );

    await expect(
      getReferralWriteCapabilities()
    ).rejects.toThrow(
      "Kebijakan penerimaan rujukan tidak tersedia."
    );
  });

  it("rejects network failure", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn().mockRejectedValue(
        new Error("Network unavailable")
      )
    );

    await expect(
      getReferralWriteCapabilities()
    ).rejects.toThrow("Network unavailable");
  });
});
