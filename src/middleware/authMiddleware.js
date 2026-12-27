import jwt from "jsonwebtoken";
import mongoose from "mongoose";
import User from "../models/User.js";
import {
  isCampusMode,
  normalizeCampusUserClaims,
  verifyCampusToken,
} from "../utils/campusAuth.js";

const parseCookieToken = (cookieHeader = "") => {
  if (!cookieHeader) return null;

  const cookies = cookieHeader.split(";");
  const jwtCookie = cookies.find((cookie) => cookie.trim().startsWith("jwt="));
  if (!jwtCookie) return null;

  return jwtCookie.split("=")[1] || null;
};

export const protectRoute = async (req, res, next) => {
  try {
     const authHeader = req.headers.authorization || "";
    const bearerToken = authHeader.startsWith("Bearer ")
      ? authHeader.split(" ")[1]
      : null;
    const cookieToken = parseCookieToken(req.headers.cookie || "");
    // NOTE: no ?token= query fallback — query strings land in access logs,
    // browser history, and Referer headers. Bearer header or httpOnly cookie.
    const token = bearerToken || cookieToken;
    if (!token) {
      return res.status(401).json({ message: "Unauthorized: No token provided" });
    }
    let decoded;
    let verifiedViaCampus = false;
    if (isCampusMode()) {
      try {
        decoded = await verifyCampusToken(token);
        verifiedViaCampus = true;
      } catch (campusErr) {
        if (process.env.JWT_SECRET) {
          decoded = jwt.verify(token, process.env.JWT_SECRET);
        } else {
          throw campusErr;
        }
      }
    } else {
      if (!process.env.JWT_SECRET) {
        console.error("[Auth] CRITICAL: JWT_SECRET is not defined in environment!");
      }
      // No per-request auth logging: at load-test scale, synchronous console
      // output per request (token + decoded payload) saturates the event loop
      // and the container log driver. Log only failures.
      decoded = jwt.verify(token, process.env.JWT_SECRET);
    }

    const userId = decoded.id || decoded.sub;
    if (mongoose.connection.readyState !== 1) {
      if (verifiedViaCampus) {
        req.user = normalizeCampusUserClaims(decoded);
        return next();
      }
      return res.status(503).json({ message: "Database connecting, please retry." });
    }
    const user = userId ? await User.findById(userId).select("-password") : null;
    if (!user) {
      if (verifiedViaCampus) {
        req.user = normalizeCampusUserClaims(decoded);
        return next();
      }
      return res.status(401).json({ message: "Unauthorized: User not found" });
    }

    // Use the role from the JWT token (which may differ from stored role for admins logging in as teachers/students)
    if (decoded.role) {
      user.role = decoded.role;
    }

    // ── Block Guard ──────────────────────────────────────────────────────
    if (user.isBlocked || user.status === 'blocked') {
      return res.status(403).json({
        status: 'blocked',
        message: 'This account has been blocked by an administrator. Please contact support.',
      });
    }

    // ── Suspension Guard ─────────────────────────────────────────────────
    if (user.status === 'suspended') {
      if (user.suspendedUntil && new Date(user.suspendedUntil) > new Date()) {
        const resumeStr = new Date(user.suspendedUntil).toLocaleDateString('en-GB', { day: 'numeric', month: 'long', year: 'numeric', hour: '2-digit', minute: '2-digit' });
        return res.status(403).json({
          status: 'suspended',
          suspendedUntil: user.suspendedUntil,
          message: `Your account is temporarily suspended until ${resumeStr}. Reason: ${user.suspensionReason || 'Administrative review'}`,
        });
      } else {
        user.status = 'active';
        user.suspendedUntil = null;
        user.suspensionReason = '';
        await user.save();
      }
    }

    // ── Soft-deletion guard ────────────────────────────────────────────────
    // Allow /auth/me, /logout, and cancel-deletion routes through so the user can retrieve their profile,
    // view the Reactivation page, reactivate their account, or log out. Block other operational routes.
    const path = req.path || '';
    const origUrl = req.originalUrl || '';
    const isAllowedPendingRoute =
      path.endsWith('/delete-account/cancel') ||
      path.endsWith('/delete-account/request-reactivate-otp') ||
      path.endsWith('/logout') ||
      path === '/me' ||
      origUrl.includes('/auth/me') ||
      origUrl.includes('/user/logout');

    if (user.status === 'pending_deletion' && !isAllowedPendingRoute) {
      return res.status(403).json({
        status: 'pending_deletion',
        permanentDeleteAt: user.permanentDeleteAt,
        message: 'Your account is scheduled for deletion. Log in to cancel and reactivate.',
      });
    }

    req.user = user;
    next();
  } catch (error) {
    console.error("[Auth] JWT Verification Error:", error.message);
    return res.status(401).json({ message: `Unauthorized: ${error.message}` });
  }
};

export const optionalAuth = async (req, res, next) => {
  try {
    const authHeader = req.headers.authorization || "";
    const bearerToken = authHeader.startsWith("Bearer ")
      ? authHeader.split(" ")[1]
      : null;
    const cookieToken = parseCookieToken(req.headers.cookie || "");

    // NOTE: no ?token= query fallback (see protectRoute).
    const token = bearerToken || cookieToken;
    if (token) {
      let decoded = null;
      let verifiedViaCampus = false;
      if (isCampusMode()) {
        try {
          decoded = await verifyCampusToken(token);
          verifiedViaCampus = true;
        } catch {
          if (process.env.JWT_SECRET) {
            decoded = jwt.verify(token, process.env.JWT_SECRET);
          }
        }
      } else if (process.env.JWT_SECRET && mongoose.connection.readyState === 1) {
        decoded = jwt.verify(token, process.env.JWT_SECRET);
      }

      if (decoded) {
        const userId = decoded.id || decoded.sub;
        if (mongoose.connection.readyState === 1 && userId) {
          const user = await User.findById(userId).select("-password");
          if (user) {
            if (decoded.role) user.role = decoded.role;
            req.user = user;
          } else if (verifiedViaCampus) {
            req.user = normalizeCampusUserClaims(decoded);
          }
        } else if (verifiedViaCampus) {
          req.user = normalizeCampusUserClaims(decoded);
        }
      }
    }
  } catch (error) {
    // Ignore invalid token for optional auth
  }
  next();
};

export const requireAdmin = (req, res, next) => {
  if (!req.user) {
    return res.status(401).json({ message: "Authentication required" });
  }
  // Server-canonical ADMIN_EMAILS first; VITE_ fallback for legacy deploys.
  const adminEmails = (process.env.ADMIN_EMAILS || process.env.VITE_ADMIN_EMAILS || "")
    .split(",")
    .map((e) => e.trim().toLowerCase());

  if (
    req.user.role === "admin" ||
    (req.user.email && adminEmails.includes(req.user.email.toLowerCase()))
  ) {
    return next();
  }
  return res.status(403).json({ message: "Admin access required" });
};

export const requireInstituteAdmin = (req, res, next) => {
  if (!req.user) {
    return res.status(401).json({ message: "Authentication required" });
  }
  if (req.user.role !== "institute_admin" || !req.user.instituteId) {
    return res.status(403).json({
      success: false,
      message: "Institute admin access required. Please sign in at /institute/login",
    });
  }
  if (req.user.isBlocked || req.user.status === "blocked" || req.user.status === "suspended") {
    return res.status(403).json({
      success: false,
      message: "This institute admin account is disabled.",
    });
  }
  return next();
};

/**
 * Role-based access middleware factory.
 * Usage: requireRole('teacher', 'user', 'admin')
 * Blocks any user whose role is NOT in the allowedRoles list.
 * Always allows 'admin' through unless explicitly excluded.
 */
export const requireRole = (...allowedRoles) => (req, res, next) => {
  if (!req.user) {
    return res.status(401).json({ message: "Authentication required" });
  }
  const role = req.user.role;
  if (!allowedRoles.includes(role)) {
    return res.status(403).json({
      success: false,
      message: `Access denied. This action requires one of the following roles: ${allowedRoles.join(', ')}. Your role: ${role}.`,
    });
  }
  next();
};