import test, { mock } from "node:test";
import assert from "node:assert/strict";
import express from "express";

const root = new URL("../src/", import.meta.url);

const calls = {
  sqlite: 0,
  minio: 0,
  fabric: 0,
};

function forbidden(name) {
  calls[name]++;
  throw new Error(`FORBIDDEN_SIDE_EFFECT_${name}`);
}

const db = {
  prepare() {
    forbidden("sqlite");
  },
  transaction() {
    forbidden("sqlite");
  },
};

mock.module(new URL("config/database.js", root), {
  defaultExport: db,
});

mock.module(
  new URL("config/m17StagingRuntimeGuard.js", root),
  {
    namedExports: {
      isUbuntuM17DatabaseRuntime: () => true,
      isUbuntuM17HostRuntime: () => true,
      isLegacyM17DatabaseRuntime: () => false,
      isLegacyM17GatewayRuntime: () => false,
      isLegacyM17LiveRuntime: () => false,
      isM17DatabaseRuntime: () => true,
    },
  },
);

mock.module(new URL("config/minio.js", root), {
  namedExports: {
    BUCKET: "synthetic-test-only",
    minioClient: {
      statObject: () => forbidden("minio"),
      putObject: () => forbidden("minio"),
      getObject: () => forbidden("minio"),
    },
    checkMinio: () => forbidden("minio"),
  },
});

mock.module(new URL("services/fabricService.js", root), {
  namedExports: {
    createReferralOnFabric: () => forbidden("fabric"),
    getReferralFromFabric: () => forbidden("fabric"),
  },
});

mock.module(new URL("middleware/auth.js", root), {
  namedExports: {
    requireRole(role) {
      return [
        (req, _res, next) => {
          req.user = {
            userId: "synthetic-sender",
            role: "org1",
            institutionId: "org1",
            institution: "Org1MSP",
          };
          next();
        },
        (req, res, next) => {
          if (req.user.role !== role) {
            return res.sendStatus(403);
          }
          next();
        },
      ];
    },
  },
});

// Receiver GET middleware is instantiated during route import.
// This POST-only test must not initialize its SQLite statement.
mock.module(new URL("middleware/referralAccess.js", root), {
  namedExports: {
    createReferralAccessGuard() {
      return (_req, _res, next) => next();
    },
  },
});

const { default: router } = await import(
  new URL("routes/referralRoutes.js", root)
);

test(
  "Ubuntu staging POST fails before storage or admission",
  async () => {
    const app = express();
    app.use(express.json());
    app.use("/api", router);

    const server = await new Promise((resolve, reject) => {
      const s = app.listen(0, "127.0.0.1");
      s.once("listening", () => resolve(s));
      s.once("error", reject);
    });

    try {
      const url =
        `http://127.0.0.1:${server.address().port}` +
        "/api/referrals";

      const response = await fetch(url, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          referralId: "SYNTHETIC_BLOCKED_TEST",
        }),
      });

      const body = await response.json();

      assert.equal(response.status, 503);
      assert.equal(body.status, "unavailable");
      assert.equal(
        body.reason,
        "M17_UBUNTU_SUBMISSION_NOT_AUTHORIZED"
      );

      assert.deepEqual(calls, {
        sqlite: 0,
        minio: 0,
        fabric: 0,
      });

      console.log("UBUNTU_POST_HTTP_503=PASS");
      console.log("UBUNTU_POST_REASON=PASS");
      console.log("SQLITE_WRITE_PATH_NOT_REACHED=PASS");
      console.log("MINIO_WRITE_PATH_NOT_REACHED=PASS");
      console.log("FABRIC_PATH_NOT_REACHED=PASS");
    } finally {
      await new Promise((resolve, reject) => {
        server.close(error =>
          error ? reject(error) : resolve()
        );
      });
    }
  }
);
