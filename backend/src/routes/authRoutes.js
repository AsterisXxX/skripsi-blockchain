import { Router } from "express";
import { login, logout, me, requireAuth } from "../middleware/auth.js";

const router = Router();

// Prevent caching of authentication and session responses.
router.use((req, res, next) => {
  res.set("Cache-Control", "no-store");
  next();
});

router.post("/login", login);
router.get("/me", requireAuth, me);
router.post("/logout", requireAuth, logout);

export default router;
