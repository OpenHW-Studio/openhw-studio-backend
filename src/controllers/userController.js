import argon2 from "argon2";
import bcrypt from "bcryptjs";
import crypto from "crypto";
import fs from "fs";
import path from "path";
import User from "../models/User.js";
import { classroomAssetsRoot } from "../middleware/classroomUpload.js";
import BlockedEmail from "../models/BlockedEmail.js";
import sendEmail from "../utils/sendEmail.js";
import { buildWelcomeOnboardingEmail } from "../utils/userEmailTemplates.js";
import generateToken from "../utils/helper/token.js";


const normalizeEmail = (rawEmail = "") => rawEmail.trim().toLowerCase();
const isNonEmptyString = (value) =>
  typeof value === "string" && value.trim().length > 0;
const isValidEmailFormat = (value = "") =>
  /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(value);
const pickFirstNonEmptyString = (...values) =>
  values.find((value) => isNonEmptyString(value));
const isStrongPassword = (password = "") =>
  /^(?=.*[a-z])(?=.*[A-Z])(?=.*\d)(?=.*[@#$!%*?&]).{8,}$/.test(password);
const isBcryptHash = (hash = "") =>
  typeof hash === "string" && /^\$2[aby]\$/.test(hash);
const verifyPassword = async (storedHash, plainPassword) => {
  if (typeof storedHash !== "string" || !storedHash) {
    return { ok: false, needsRehash: false };
  }

  if (isBcryptHash(storedHash)) {
    const ok = await bcrypt.compare(plainPassword, storedHash);
    return { ok, needsRehash: ok };
  }

  const ok = await argon2.verify(storedHash, plainPassword);
  return { ok, needsRehash: false };
};

const serializeUser = (user) => ({
  id: user._id,
  name: user.name,
  email: user.email,
  role: user.role,
  school: user.school,
  classStandard: user.classStandard,
  bio: user.bio,
  image: user.image,
  points: user.points,
  coins: user.coins,
  level: user.level,
  badges: user.badges,
  status: user.status || 'active',
  deletionRequestedAt: user.deletionRequestedAt || null,
  permanentDeleteAt: user.permanentDeleteAt || null,
});

// Sign-in brute-force guard (per email+IP, in-memory).
// Survives nothing (restart clears it) by design — Mongo-backed lockout
// already exists on the model (failed_attempts/account_locked_until) for
// durable enforcement; this stops rapid-fire guessing between restarts.
const signinAttempts = new Map(); // key -> { count, firstAt, lockedUntil }
const SIGNIN_MAX_ATTEMPTS = Math.max(1, Number(process.env.SIGNIN_MAX_ATTEMPTS || 10));
const SIGNIN_WINDOW_MS = Number(process.env.SIGNIN_WINDOW_MS || 15 * 60 * 1000);
const SIGNIN_LOCK_MS = Number(process.env.SIGNIN_LOCK_MS || 15 * 60 * 1000);

const signinThrottleKey = (email, ip) => `${email}::${ip}`;

const checkSigninThrottle = (email, ip) => {
  const key = signinThrottleKey(email, ip);
  const now = Date.now();
  const entry = signinAttempts.get(key);
  if (!entry) return null;
  if (entry.lockedUntil && now < entry.lockedUntil) {
    return Math.ceil((entry.lockedUntil - now) / 1000);
  }
  if (now - entry.firstAt > SIGNIN_WINDOW_MS) {
    signinAttempts.delete(key);
    return null;
  }
  return null;
};

const recordSigninFailure = (email, ip) => {
  const key = signinThrottleKey(email, ip);
  const now = Date.now();
  const entry = signinAttempts.get(key);
  if (!entry || now - entry.firstAt > SIGNIN_WINDOW_MS) {
    signinAttempts.set(key, { count: 1, firstAt: now, lockedUntil: 0 });
    return;
  }
  entry.count += 1;
  if (entry.count >= SIGNIN_MAX_ATTEMPTS) {
    entry.lockedUntil = now + SIGNIN_LOCK_MS;
  }
};

const clearSigninThrottle = (email, ip) => {
  signinAttempts.delete(signinThrottleKey(email, ip));
};

const signinUser = async (req, res) => {
  try {
    const { email, password, role } = req.body;
    const sanitizedEmail = normalizeEmail(email || "");
    const clientIp = req.ip || req.socket?.remoteAddress || 'unknown';

    // Generic message used for every credential failure so attackers can't
    // distinguish "no such email" from "wrong password" (user enumeration).
    const GENERIC_FAIL = { message: "Invalid email or password." };

    // Throttle check runs before any DB/user lookup so locked-out
    // email+IP pairs cost no hashing and leak no existence signal.
    const lockedSecs = checkSigninThrottle(sanitizedEmail, clientIp);
    if (lockedSecs) {
      res.setHeader('Retry-After', String(lockedSecs));
      return res.status(429).json({
        message: `Too many sign-in attempts. Try again in ${Math.ceil(lockedSecs / 60)} minute(s).`,
      });
    }

    const user = await User.findOne({ email: sanitizedEmail });

    // Durable per-account lockout (survives restarts via the User model).
    if (user?.account_locked_until && new Date(user.account_locked_until) > new Date()) {
      const secs = Math.ceil((new Date(user.account_locked_until) - Date.now()) / 1000);
      res.setHeader('Retry-After', String(secs));
      return res.status(429).json({
        message: `Too many sign-in attempts. Try again in ${Math.ceil(secs / 60)} minute(s).`,
      });
    }

    // Unknown email: run a dummy verify so response time matches the
    // wrong-password path (timing side-channel), then fail generically.
    if (!user) {
      try { await verifyPassword(await argon2.hash("dummy-timing-filler"), password || "x"); } catch {}
      recordSigninFailure(sanitizedEmail, clientIp);
      return res.status(401).json(GENERIC_FAIL);
    }

    // ── Block Guard ──────────────────────────────────────────────────────
    const isBlocked = user.isBlocked || user.status === 'blocked' || await BlockedEmail.findOne({ email: sanitizedEmail });
    if (isBlocked) {
      return res.status(403).json({
        message: "This account has been blocked by an administrator. Please contact support if you believe this is an error."
      });
    }

    // ── Suspension Guard ─────────────────────────────────────────────────
    if (user.status === 'suspended') {
      if (user.suspendedUntil && new Date(user.suspendedUntil) > new Date()) {
        const resumeStr = new Date(user.suspendedUntil).toLocaleDateString('en-GB', { day: 'numeric', month: 'long', year: 'numeric', hour: '2-digit', minute: '2-digit' });
        return res.status(403).json({
          message: `Your account is temporarily suspended until ${resumeStr}. Reason: ${user.suspensionReason || 'Administrative review'}`
        });
      } else {
        user.status = 'active';
        user.suspendedUntil = null;
        user.suspensionReason = '';
        await user.save();
      }
    }

    // ── 1-email-1-role strict enforcement ────────────────────────────────
    if (user.role !== 'admin') {
      if (!role) {
        return res.status(400).json({ message: "Login portal not specified." });
      }
      if (user.role !== role) {
        const portalName = (r) => r === 'user' ? 'User Node portal (/login)'
          : r === 'student' ? 'Classroom portal as Student'
          : r === 'teacher' ? 'Classroom portal as Teacher'
          : `${r} portal`;
        return res.status(403).json({
          message: `This account is registered as a ${user.role}. Please sign in via the ${portalName(user.role)}.`,
          registeredRole: user.role
        });
      }
    }

    if (!user.password) {
      recordSigninFailure(sanitizedEmail, clientIp);
      return res.status(401).json({
        message: "This account uses Google sign-in. Please use Continue with Google.",
      });
    }

    const { ok: isMatch } = await verifyPassword(user.password, password);
    if (!isMatch) {
      recordSigninFailure(sanitizedEmail, clientIp);
      // Durable lockout: escalate after repeated failures on this account.
      try {
        user.failed_attempts = (user.failed_attempts || 0) + 1;
        if (user.failed_attempts >= SIGNIN_MAX_ATTEMPTS) {
          user.account_locked_until = new Date(Date.now() + SIGNIN_LOCK_MS);
          user.failed_attempts = 0;
        }
        await user.save();
      } catch {}
      return res.status(401).json(GENERIC_FAIL);
    }

    clearSigninThrottle(sanitizedEmail, clientIp);
    try {
      if (user.failed_attempts || user.account_locked_until) {
        user.failed_attempts = 0;
        user.account_locked_until = null;
        await user.save();
      }
    } catch {}

    // Strict portal isolation: institute_admin must use /institute/login (with Email OTP).
    if (user.role === 'institute_admin') {
      return res.status(403).json({
        message: "Please sign in at /institute/login",
      });
    }

    // If admin is logging in as teacher/student/user, override the role in the JWT
    let roleForToken = user.role;
    if (user.role === 'admin' && role && ['teacher', 'student', 'user'].includes(role)) {
      roleForToken = role;
    }
    const token = generateToken(user, roleForToken);
    res.cookie("jwt", token, {
      httpOnly: true,
      sameSite: "strict",
      secure: process.env.NODE_ENV === "production",
      maxAge: 24 * 60 * 60 * 1000,
    });

    // For the response, use the requested login role instead of stored role
    // This allows admins to login as teacher/student/user portals
    const responseUser = serializeUser(user);
    if (role && ['teacher', 'student', 'user'].includes(role) && user.role === 'admin') {
      responseUser.role = role;
    }

    res.status(200).json({
      message: "Login successful",
      token,
      user: responseUser,
    });
  } catch (error) {
    res.status(500).json({ message: "Server error", error: error.message });
  }
};

const signupUser = async (req, res) => {
  try {
    const {
      name,
      email,
      password,
      role,
      school,
      classStandard,
      bio,
      image,
    } = req.body || {};

    const hasValidName = isNonEmptyString(name);
    const hasValidEmail = isNonEmptyString(email);
    const hasValidPassword = isNonEmptyString(password);

    if (!hasValidName || !hasValidEmail || !hasValidPassword) {
      return res.status(400).json({
        error: "Name, email, and password must be non-empty strings.",
      });
    }
    if (!isStrongPassword(password)) {
      return res.status(400).json({
        error:
          "Password must be at least 8 characters long and include uppercase, lowercase, number, and special symbol.",
      });
    }

    const sanitizedEmail =
      typeof email === "string" ? normalizeEmail(email) : "";
    if (!isValidEmailFormat(sanitizedEmail)) {
      return res
        .status(400)
        .json({ error: "Please provide a valid email address." });
    }

    if (!process.env.JWT_SECRET) {
      console.error("JWT_SECRET is not configured.");
      return res.status(500).json({ error: "Server configuration error." });
    }

    const isBlocked = await BlockedEmail.findOne({ email: sanitizedEmail });
    if (isBlocked) {
      return res.status(403).json({
        error: "This email address has been blocked from registering on this platform. Please contact support if you believe this is an error."
      });
    }

    const existingUser = await User.findOne({ email: sanitizedEmail });
    if (existingUser) {
      return res
        .status(409)
        .json({ error: "An account with this email already exists." });
    }

    const hashedPassword = await argon2.hash(password);

    const allowedRoles = ["student", "teacher", "user"];
    const selectedRole = allowedRoles.includes(role) ? role : "user";
    const resolvedSchool = pickFirstNonEmptyString(school);
    const resolvedStandard = pickFirstNonEmptyString(classStandard);

    const user = await User.create({
      name: name.trim(),
      email: sanitizedEmail,
      password: hashedPassword,
      role: selectedRole,
      school: resolvedSchool ? resolvedSchool.trim() : undefined,
      classStandard: resolvedStandard ? resolvedStandard.trim() : undefined,
      bio: isNonEmptyString(bio) ? bio.trim() : undefined,
      image: isNonEmptyString(image) ? image.trim() : undefined,
    });

    // Send onboarding welcome email in background
    try {
      const emailContent = buildWelcomeOnboardingEmail(user.name || 'there');
      sendEmail({
        email: user.email,
        subject: emailContent.subject,
        message: emailContent.message,
        html: emailContent.html,
      }).catch((emailErr) => {
        console.error('[signupUser:WelcomeEmail] Failed to send welcome email:', emailErr.message);
      });
    } catch (err) {
      console.error('[signupUser:WelcomeEmail] Template build error:', err.message);
    }

    const token = generateToken(user, selectedRole);
    res.cookie("jwt", token, {
      httpOnly: true,
      sameSite: "strict",
      secure: process.env.NODE_ENV === "production",
      maxAge: 24 * 60 * 60 * 1000,
    });

    return res.status(201).json({
      message: "User registered successfully.",
      user: serializeUser(user),
      token,
    });
  } catch (error) {
    if (error && (error.code === 11000 || error.code === 11001)) {
      return res
        .status(409)
        .json({ error: "An account with this email already exists." });
    }
    console.error("Error during user signup:", error);
    return res.status(500).json({ error: "Failed to register user." });
  }
};

const logoutController = async (req, res) => {
  try {
    res.clearCookie("jwt", { httpOnly: true, sameSite: "strict", secure: process.env.NODE_ENV === "production" });
    res.clearCookie("connect.sid");
    if (req.session && typeof req.session.destroy === "function") {
      req.session.destroy(() => {});
    }
    if (req.user) {
      req.user = null;
    }
    res.status(200).json({ message: "User logged out successfully" });
  } catch (error) {
    console.log("Error in logoutController: ", error);
    res.status(500).json({ error: error.message });
  }
};

const getUserProfile = async (req, res) => {
  try {
    // make sure to exclude sensitive fields and populate classes
    const user = await User.findById(req.user._id)
      .select("-password -resetPasswordToken -resetPasswordExpires")
      .populate("classes");

    if (!user) {
      return res.status(404).json({ message: "User not found" });
    }

    const profile = user.toObject();
    // Respect role from JWT (middleware may override role for admin-login-as flows)
    if (req.user && req.user.role) profile.role = req.user.role;
    delete profile.email;

    return res.status(200).json({
      message: "User profile fetched successfully",
      user: profile,
    });
  } catch (error) {
    return res.status(500).json({ message: "Failed to fetch user profile", error: error.message });
  }
};

const updateUserProfile = async (req, res) => {
  try {
    const allowedRoles = ["student", "teacher", "admin"];
    const updatableFields = ["name", "email", "role", "school", "classStandard", "bio", "image"];
    const updates = {};

    for (const field of updatableFields) {
      if (Object.prototype.hasOwnProperty.call(req.body, field)) {
        updates[field] = req.body[field];
      }
    }

    if (Object.prototype.hasOwnProperty.call(req.body, "school")) {
      updates.school = req.body.school;
    }

    if (Object.prototype.hasOwnProperty.call(req.body, "classStandard")) {
      updates.classStandard = req.body.classStandard;
    }

    if (typeof updates.name === "string") updates.name = updates.name.trim();
    if (typeof updates.email === "string") updates.email = normalizeEmail(updates.email);
    if (typeof updates.school === "string") updates.school = updates.school.trim();
    if (typeof updates.classStandard === "string") updates.classStandard = updates.classStandard.trim();
    if (typeof updates.bio === "string") updates.bio = updates.bio.trim();
    if (typeof updates.image === "string") updates.image = updates.image.trim();

    if (Object.prototype.hasOwnProperty.call(updates, "name") && !updates.name) {
      return res.status(400).json({ message: "Name is required" });
    }

    if (Object.prototype.hasOwnProperty.call(updates, "email")) {
      if (!updates.email || !isValidEmailFormat(updates.email)) {
        return res.status(400).json({ message: "A valid email is required" });
      }

      const existingUser = await User.findOne({
        email: updates.email,
        _id: { $ne: req.user._id },
      }).select("_id");

      if (existingUser) {
        return res.status(409).json({ message: "An account with this email already exists." });
      }
    }

    if (updates.role && !allowedRoles.includes(updates.role)) {
      return res.status(400).json({ message: "Invalid role" });
    }

    // Prevent privilege escalation — only an admin can grant admin role
    if (updates.role === "admin" && req.user.role !== "admin") {
      return res.status(403).json({ message: "Not authorised to assign admin role" });
    }

    if (
      Object.prototype.hasOwnProperty.call(updates, "image") &&
      updates.image !== req.user.image &&
      typeof req.user.image === "string"
    ) {
      const marker = "/uploads/classroom/";
      const idx = req.user.image.indexOf(marker);
      if (idx !== -1) {
        const relPath = req.user.image.slice(idx + marker.length);
        if (relPath.startsWith("profiles/")) {
          const oldFilePath = path.resolve(classroomAssetsRoot, relPath);
          if (oldFilePath.startsWith(path.resolve(classroomAssetsRoot))) {
            fs.promises.unlink(oldFilePath).catch(() => {});
          }
        }
      }
    }

    const updatedUser = await User.findByIdAndUpdate(req.user._id, updates, {
      new: true,
      runValidators: true,
    }).select("-password");

    return res.status(200).json({
      message: "Profile updated successfully",
      user: serializeUser(updatedUser),
    });
  } catch (error) {
    return res.status(500).json({ message: "Failed to update profile", error: error.message });
  }
};

const googleLogin = async (req, res) => {
  try {
    const { access_token, role } = req.body;

    if (!access_token) {
      return res.status(400).json({ message: "Google access token is required." });
    }

    // Verify token with Google API directly using fetch or axios
    // Because frontend uses @react-oauth/google useGoogleLogin, it sends an access token, not an ID token.
    const googleRes = await fetch('https://www.googleapis.com/oauth2/v3/userinfo', {
      headers: { Authorization: `Bearer ${access_token}` }
    });

    if (!googleRes.ok) {
      return res.status(401).json({ message: "Invalid Google access token." });
    }

    const payload = await googleRes.json();
    const { email, name, picture } = payload;
    const cleanGoogleEmail = (email || '').trim().toLowerCase();

    // Check if email is blocked on the platform
    const isGoogleEmailBlocked = await BlockedEmail.findOne({ email: cleanGoogleEmail });

    // Check if user exists
    let user = await User.findOne({ email: cleanGoogleEmail });

    if (!user) {
      if (isGoogleEmailBlocked) {
        return res.status(403).json({
          message: "This email address has been blocked from registering on this platform. Please contact support if you believe this is an error."
        });
      }

      // If user doesn't exist, create them
      const allowedRoles = ["student", "teacher", "user", "admin"];
      let selectedRole = allowedRoles.includes(role) ? role : "user";

      // Auto-grant admin role if email is in ADMIN_EMAILS
      const adminEmails = (process.env.ADMIN_EMAILS || process.env.VITE_ADMIN_EMAILS || "").split(',').map(e => e.trim().toLowerCase());
      if (adminEmails.includes(email.toLowerCase())) {
        selectedRole = "admin";
      }

      user = await User.create({
        name,
        email,
        role: selectedRole,
        password: crypto.randomBytes(32).toString("hex"), // Secure dummy password — Google users authenticate via OAuth
        // Optional: save picture if your schema supports it
      });

      // Send onboarding welcome email for first-time Google signin
      try {
        const emailContent = buildWelcomeOnboardingEmail(user.name || 'there');
        sendEmail({
          email: user.email,
          subject: emailContent.subject,
          message: emailContent.message,
          html: emailContent.html,
        }).catch((emailErr) => {
          console.error('[googleLogin:WelcomeEmail] Failed to send welcome email:', emailErr.message);
        });
      } catch (err) {
        console.error('[googleLogin:WelcomeEmail] Template build error:', err.message);
      }
    } else {
      if (user.isBlocked || user.status === 'blocked' || isGoogleEmailBlocked) {
        return res.status(403).json({
          message: "This account has been blocked by an administrator. Please contact support if you believe this is an error."
        });
      }

      // Suspension Guard
      if (user.status === 'suspended') {
        if (user.suspendedUntil && new Date(user.suspendedUntil) > new Date()) {
          const resumeStr = new Date(user.suspendedUntil).toLocaleDateString('en-GB', { day: 'numeric', month: 'long', year: 'numeric', hour: '2-digit', minute: '2-digit' });
          return res.status(403).json({
            message: `Your account is temporarily suspended until ${resumeStr}. Reason: ${user.suspensionReason || 'Administrative review'}`
          });
        } else {
          user.status = 'active';
          user.suspendedUntil = null;
          user.suspensionReason = '';
          await user.save();
        }
      }
      // Auto-upgrade existing user to admin if email is in ADMIN_EMAILS
      const adminEmails = (process.env.ADMIN_EMAILS || process.env.VITE_ADMIN_EMAILS || "").split(',').map(e => e.trim().toLowerCase());
      if (adminEmails.includes(user.email.toLowerCase()) && user.role !== "admin") {
        user.role = "admin";
        await user.save();
      }

      // Strict portal isolation: institute_admin must use /institute/login (with Email OTP).
      if (user.role === 'institute_admin') {
        return res.status(403).json({
          message: "Please sign in at /institute/login",
        });
      }

      if (role && ['teacher', 'student', 'admin'].includes(role)) {
        // 1. Admin Superpower Bypass
        if (user.role === 'admin') {
          // Admin allowed everywhere
        }
        // 2. The Strict Wall: Teacher vs Student
        else if ((user.role === 'teacher' && role === 'student') ||
          (user.role === 'student' && role === 'teacher')) {
          return res.status(403).json({
            message: `This portal is restricted to ${role}s only. Your account is registered as a ${user.role}.`
          });
        }
        // 3. General User Upgrade Path
        else if (user.role === 'user' && (role === 'teacher' || role === 'student')) {
          user.role = role;
          await user.save();
        }
        // 4. Fallback for any other unauthorized cross-portal attempts
        else if (user.role !== role) {
          return res.status(403).json({
            message: `Access Denied: This portal is for ${role}s only.`
          });
        }
      }
    }

    // Generate JWT — if admin is logging in as teacher/student/user, override the role in the token
    let roleForToken = user.role;
    if (user.role === 'admin' && role && ['teacher', 'student', 'user'].includes(role)) {
      roleForToken = role;
    }
    const token = generateToken(user, roleForToken);
    res.cookie("jwt", token, {
      httpOnly: true,
      sameSite: "strict",
      secure: process.env.NODE_ENV === "production",
      maxAge: 24 * 60 * 60 * 1000,
    });

    // For the response, use the requested login role instead of stored role
    // This allows admins to login as teacher/student/user portals
    const responseUser = serializeUser(user);
    if (role && ['teacher', 'student', 'user'].includes(role) && user.role === 'admin') {
      responseUser.role = role;
    }

    return res.status(200).json({
      message: "Google login successful.",
      token,
      user: responseUser,
    });

  } catch (error) {
    console.error("Google Auth Error:", error);
    res.status(500).json({ message: "Google Authentication Failed", error: error.message });
  }
};

// Forgot-password request guard (per email+IP, in-memory).
// Always returns success so callers can't probe which emails exist.
const forgotAttempts = new Map(); // key -> { count, firstAt }
const FORGOT_MAX = Math.max(1, Number(process.env.FORGOT_MAX_PER_HOUR || 5));
const FORGOT_WINDOW_MS = 60 * 60 * 1000;

const checkForgotThrottle = (email, ip) => {
  const key = `${email}::${ip}`;
  const now = Date.now();
  const entry = forgotAttempts.get(key);
  if (!entry) return false;
  if (now - entry.firstAt > FORGOT_WINDOW_MS) {
    forgotAttempts.delete(key);
    return false;
  }
  return entry.count >= FORGOT_MAX;
};

const recordForgotAttempt = (email, ip) => {
  const key = `${email}::${ip}`;
  const now = Date.now();
  const entry = forgotAttempts.get(key);
  if (!entry || now - entry.firstAt > FORGOT_WINDOW_MS) {
    forgotAttempts.set(key, { count: 1, firstAt: now });
    return;
  }
  entry.count += 1;
};

const forgotPassword = async (req, res) => {
  try {
    const { email } = req.body;
    const sanitized = normalizeEmail(email || "");
    const clientIp = req.ip || req.socket?.remoteAddress || 'unknown';
    // Neutral response: identical whether or not the email exists.
    const NEUTRAL = { success: true, data: 'If an account exists for that email, a reset link has been sent.' };

    if (!isValidEmailFormat(sanitized)) {
      return res.status(200).json(NEUTRAL);
    }
    if (checkForgotThrottle(sanitized, clientIp)) {
      res.setHeader('Retry-After', '3600');
      return res.status(429).json({ message: "Too many reset requests. Try again later." });
    }
    recordForgotAttempt(sanitized, clientIp);

    const user = await User.findOne({ email: sanitized });

    if (!user) {
      return res.status(200).json(NEUTRAL);
    }

    // Create reset token
    const resetToken = crypto.randomBytes(20).toString('hex');

    // Hash token and set to resetPasswordToken field
    user.resetPasswordToken = crypto
      .createHash('sha256')
      .update(resetToken)
      .digest('hex');

    // Set expires
    user.resetPasswordExpires = Date.now() + 10 * 60 * 1000; // 10 minutes

    await user.save();

    const resetUrl = `${process.env.FRONTEND_URL || 'http://localhost:5173'}/reset-password/${resetToken}`;

    const message = `You are receiving this email because you (or someone else) has requested the reset of a password. Please make a POST request to: \n\n ${resetUrl}`;

    try {
      await sendEmail({
        email: user.email,
        subject: 'Password reset token',
        message,
      });

      res.status(200).json({ success: true, data: 'If an account exists for that email, a reset link has been sent.' });
    } catch (err) {
      console.error(err);
      user.resetPasswordToken = undefined;
      user.resetPasswordExpires = undefined;

      await user.save();

      res.status(500).json({ message: 'Email could not be sent' });
    }
  } catch (error) {
    res.status(500).json({ message: 'Server error', error: error.message });
  }
};

const resetPassword = async (req, res) => {
  try {
    // Get hashed token
    const resetPasswordToken = crypto
      .createHash('sha256')
      .update(req.params.token)
      .digest('hex');

    const user = await User.findOne({
      resetPasswordToken,
      resetPasswordExpires: { $gt: Date.now() },
    });

    if (!user) {
      return res.status(400).json({ message: 'Invalid token' });
    }

    // Set new password
    const { password } = req.body;
    if (!isStrongPassword(password)) {
      return res.status(400).json({
        error:
          "Password must be at least 8 characters long and include uppercase, lowercase, number, and special symbol.",
      });
    }

    user.password = await argon2.hash(password);
    user.resetPasswordToken = undefined;
    user.resetPasswordExpires = undefined;

    await user.save();

    res.status(200).json({
      success: true,
      message: 'Password reset successful',
    });
  } catch (error) {
    res.status(500).json({ message: 'Server error', error: error.message });
  }
};


const registerStudent = async (req, res) => {
  try {
    // Only teachers/admins should access this
    if (req.user.role !== "teacher" && req.user.role !== "admin") {
      return res.status(403).json({ message: "Not authorized to register students" });
    }

    const { name, dob } = req.body; // dob expected as DD/MM/YYYY
    if (!name || !dob) {
      return res.status(400).json({ message: "Name and dob (DD/MM/YYYY) are required" });
    }

    const [day, month, year] = dob.split("/");
    if (!day || !month || !year || year.length !== 4) {
      return res.status(400).json({ message: "Invalid date format. Use DD/MM/YYYY" });
    }

    // Generate random username (e.g., student_ + random string) and temp password
    const username = `student_${crypto.randomBytes(4).toString("hex")}`;
    const tempPassword = crypto.randomBytes(6).toString("hex");
    const unique_id = crypto.randomBytes(2).toString("hex").toUpperCase(); // 4 chars

    const hashedPassword = await argon2.hash(tempPassword);

    const user = await User.create({
      name,
      username,
      password: hashedPassword,
      unique_id,
      dob_day: day,
      dob_month: month,
      dob_year: year,
      role: "student",
      is_first_login: true,
    });

    res.status(201).json({
      message: "Student registered successfully",
      student: {
        username,
        tempPassword,
        unique_id,
        name: user.name
      }
    });

  } catch (error) {
    res.status(500).json({ message: "Server error", error: error.message });
  }
};

const setNewPassword = async (req, res) => {
  try {
    const { password } = req.body;
    if (!password) {
      return res.status(400).json({ message: "Password is required" });
    }
    if (!isStrongPassword(password)) {
      return res.status(400).json({
        error: "Password must be at least 8 characters long and include uppercase, lowercase, number, and special symbol.",
      });
    }

    const user = await User.findById(req.user._id);
    if (!user) {
      return res.status(404).json({ message: "User not found" });
    }

    user.password = await argon2.hash(password);
    user.is_first_login = false;
    await user.save();

    res.status(200).json({ message: "Password updated successfully. You can now use your new password." });
  } catch (error) {
    res.status(500).json({ message: "Server error", error: error.message });
  }
};

const forgotPasswordInit = async (req, res) => {
  try {
    const { username } = req.body;
    if (!username) return res.status(400).json({ message: "Username is required" });

    const user = await User.findOne({ username });
    if (!user) {
      return res.status(404).json({ message: "User not found" });
    }

    const formats = ["DDMMYYYY", "DDYYYYMM", "MMDDYYYY", "MMYYYYDD", "YYYYDDMM", "YYYYMMDD"];
    const selectedFormat = formats[Math.floor(Math.random() * formats.length)];

    res.status(200).json({
      message: "Please enter your Secret Credential",
      format: selectedFormat,
      instruction: `Enter your Secret Credential in the format: [UNIQUE_ID] + [${selectedFormat}] (No hyphens)`
    });
  } catch (error) {
    res.status(500).json({ message: "Server error", error: error.message });
  }
};

const forgotPasswordVerify = async (req, res) => {
  try {
    const { username, secretCredential, format } = req.body;
    if (!username || !secretCredential || !format) {
      return res.status(400).json({ message: "Username, secretCredential, and format are required" });
    }

    const user = await User.findOne({ username });
    if (!user) {
      return res.status(404).json({ message: "User not found" });
    }

    const unique_id_input = secretCredential.substring(0, 4);
    const date_input = secretCredential.substring(4);

    if (unique_id_input !== user.unique_id) {
      return res.status(400).json({ message: "Invalid credentials" });
    }

    const day = user.dob_day.padStart(2, '0');
    const month = user.dob_month.padStart(2, '0');
    const year = user.dob_year;

    let expectedDate = "";
    if (format === "DDMMYYYY") expectedDate = day + month + year;
    else if (format === "DDYYYYMM") expectedDate = day + year + month;
    else if (format === "MMDDYYYY") expectedDate = month + day + year;
    else if (format === "MMYYYYDD") expectedDate = month + year + day;
    else if (format === "YYYYDDMM") expectedDate = year + day + month;
    else if (format === "YYYYMMDD") expectedDate = year + month + day;
    else return res.status(400).json({ message: "Invalid format provided" });

    if (date_input !== expectedDate) {
      return res.status(400).json({ message: "Invalid secret credential" });
    }

    // Generate a temporary reset token similar to the standard email reset
    const resetToken = crypto.randomBytes(20).toString('hex');
    user.resetPasswordToken = crypto.createHash('sha256').update(resetToken).digest('hex');
    user.resetPasswordExpires = Date.now() + 10 * 60 * 1000; // 10 mins
    await user.save();

    res.status(200).json({
      message: "Secret credential verified successfully",
      resetToken // Note: In a pure API, we give the token back here to be used in the final reset request.
    });

  } catch (error) {
    res.status(500).json({ message: "Server error", error: error.message });
  }
};


export {
  signinUser,
  signupUser,
  logoutController,
  getUserProfile,
  updateUserProfile,
  googleLogin,
  forgotPassword,
  resetPassword,
  registerStudent,
  setNewPassword,
  forgotPasswordInit,
  forgotPasswordVerify
}
