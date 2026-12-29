import passport from 'passport';
import mongoose from 'mongoose';
import { Strategy as GoogleStrategy } from 'passport-google-oauth20';
import User from '../models/User.js';

// Server-canonical env first; VITE_ fallback kept only for legacy deploys
// that exported the public client ID under the Vite name.
const googleClientId = process.env.GOOGLE_CLIENT_ID || process.env.VITE_GOOGLE_CLIENT_ID;
const googleClientSecret = process.env.GOOGLE_CLIENT_SECRET;

if (googleClientId && googleClientSecret &&
    !googleClientId.includes('YOUR_') && !googleClientSecret.includes('YOUR_')) {
    passport.use(
        new GoogleStrategy(
            {
                clientID: googleClientId,
                clientSecret: googleClientSecret,
                callbackURL: process.env.GOOGLE_CALLBACK_URL || 'http://localhost:5001/auth/google/callback',
                // Pass the request object to the verify callback so we can read oauthState
                passReqToCallback: true,
            },
            async (req, accessToken, refreshToken, profile, done) => {
                try {
                    if (mongoose.connection.readyState !== 1) {
                        return done(new Error('Database unavailable. Please try again shortly.'), null);
                    }
                    const email = profile.emails?.[0]?.value;
                    if (!email) {
                        return done(new Error('Google account has no verified email.'), null);
                    }

                    // Find existing user by Google ID or by email
                    let user = await User.findOne({
                        $or: [
                            { googleId: profile.id },
                            { email },
                        ]
                    });

                    if (user) {
                        // Existing user — link their Google ID if not already linked
                        if (!user.googleId) {
                            user.googleId = profile.id;
                            await user.save();
                        }
                        
                        // Auto-upgrade existing user to admin if email is in ADMIN_EMAILS
                        const adminEmails = (process.env.ADMIN_EMAILS || process.env.VITE_ADMIN_EMAILS || "").split(',').map(e => e.trim().toLowerCase());
                        if (adminEmails.includes(email.toLowerCase()) && user.role !== 'admin') {
                            user.role = 'admin';
                            await user.save();
                        }
                        
                        return done(null, user);
                    }

                    if (req.oauthState?.portal === 'institute') {
                        return done(new Error('No institute admin account found for this Google email.'), null);
                    }

                    // ── New user ──────────────────────────────────────────────
                    // Read the state that was attached in the callback route
                    const state = req.oauthState || {};
                    const allowedRoles = ['student', 'teacher', 'user'];
                    let role = allowedRoles.includes(state.role) ? state.role : 'user';

                    // Auto-grant admin role if email is in ADMIN_EMAILS
                    const adminEmails = (process.env.ADMIN_EMAILS || process.env.VITE_ADMIN_EMAILS || "").split(',').map(e => e.trim().toLowerCase());
                    if (adminEmails.includes(email.toLowerCase())) {
                        role = 'admin';
                    }

                    // Google provides name, email, and picture — use picture as default image
                    const picture = profile.photos?.[0]?.value || '';

                    user = await User.create({
                        googleId: profile.id,
                        name: profile.displayName,
                        email,
                        role,
                        image: picture,
                        // Optional fields from state (student-specific)
                        ...(state.school && { school: state.school }),
                        ...(state.classStandard && { classStandard: state.classStandard }),
                    });

                    return done(null, user);
                } catch (err) {
                    return done(err, null);
                }
            }
        )
    );
    console.log('✅ Google OAuth strategy registered');
} else {
    console.warn('⚠️  Google OAuth credentials not configured — /auth/google routes will be unavailable');
    console.warn('   Add GOOGLE_CLIENT_ID and GOOGLE_CLIENT_SECRET to your env file');
}

passport.serializeUser((user, done) => {
    done(null, user.id);
});

passport.deserializeUser(async (id, done) => {
    try {
        if (mongoose.connection.readyState !== 1) {
            return done(null, false);
        }
        const user = await User.findById(id);
        done(null, user);
    } catch (err) {
        done(err, null);
    }
});

export default passport;
