import * as Sentry from '@sentry/node';
import { firebaseAuth } from '../../config/firebase.js';
import { prisma } from '../../config/db.js';
import { runInBackground } from '../utils/background.js';
import { UnauthorizedError, ForbiddenError } from '../errors/AppError.js';

// verifies a Firebase ID token, attaches req.firebaseUser (raw decoded claims).
// checkRevoked:true is what makes admin.auth().revokeRefreshTokens(uid) — logout-all-devices —
// take effect before the token's own 1h expiry, but it costs a ~280ms call to Firebase.
// So the revocation check runs at most once per uid per REVOKE_CHECK_TTL_MS on this
// instance; in between, the signature/expiry check is local (certs are cached by the SDK).
// ponytail: revocation can lag up to 60s; per-instance Map, move to Redis if instances multiply.
const REVOKE_CHECK_TTL_MS = 60_000;
const revokeCheckedAt = new Map(); // uid -> ms timestamp of last passing revocation check

export async function authenticate(req, res, next) {
  const header = req.headers.authorization;
  if (!header?.startsWith('Bearer ')) {
    return next(new UnauthorizedError('Missing token'));
  }

  // On a cold instance connecting to the DB takes 1-2s: do it while Firebase checks the
  // token, not after. No-op once connected; if it fails, the next query connects again.
  // Not done at boot, where Vercel can freeze the instance halfway through connecting.
  runInBackground(prisma.$connect());

  try {
    const token = header.split(' ')[1];
    let decoded = await firebaseAuth.verifyIdToken(token);
    if (!(Date.now() - (revokeCheckedAt.get(decoded.uid) ?? 0) < REVOKE_CHECK_TTL_MS)) {
      revokeCheckedAt.delete(decoded.uid);
      decoded = await firebaseAuth.verifyIdToken(token, true);
      revokeCheckedAt.set(decoded.uid, Date.now());
    }
    req.firebaseUser = decoded;
    next();
  } catch (err) {
    if (err.code === 'auth/id-token-revoked') {
      return next(new UnauthorizedError('Session revoked, please log in again'));
    }
    next(new UnauthorizedError('Invalid or expired token'));
  }
}

// resolves the DB User row for the verified Firebase user and attaches it as req.user.
// runs after authenticate; separate step because not every route needs the DB hit
// (a route that only cares about identity can stop at req.firebaseUser).
export async function loadUser(req, res, next) {
  try {
    const user = await prisma.user.findUnique({ where: { firebaseUid: req.firebaseUser.uid } });
    if (!user) return next(new UnauthorizedError('No account linked to this Firebase user'));
    if (user.status === 'BLOCKED') return next(new ForbiddenError('This account has been blocked. Contact IrriKart support.'));
    req.user = user;
    // id + role only — no email/phone sent to Sentry
    Sentry.setUser({ id: user.id, role: user.role });
    next();
  } catch (err) {
    next(err);
  }
}

// role gate — reads role off our own User row (req.user), not the Firebase token,
// since role is app-level state Firebase has no concept of. Requires a middleware
// upstream (e.g. loadUser) to have already attached req.user from the DB.
export function authorize(...allowedRoles) {
  return (req, res, next) => {
    if (!allowedRoles.includes(req.user?.role)) {
      return next(new ForbiddenError('Insufficient permissions'));
    }
    next();
  };
}

// admin areas a SUB_ADMIN can be granted. ADMIN implicitly has all of them, plus
// staff management, which is never delegable.
export const ADMIN_PERMISSIONS = ['catalog', 'inventory', 'orders', 'payments', 'vendors'];

// per-area gate for the admin router — runs after authorize('ADMIN', 'SUB_ADMIN')
export function requirePermission(permission) {
  return (req, res, next) => {
    if (req.user?.role === 'ADMIN') return next();
    if (req.user?.role === 'SUB_ADMIN' && req.user.permissions.includes(permission)) return next();
    next(new ForbiddenError('Insufficient permissions'));
  };
}

// resolves the Vendor row owned by req.user and attaches it as req.vendor. Runs after
// authorize('VENDOR'); a VENDOR-role user with no linked Vendor row, or one that's been
// suspended, is forbidden rather than let through with no vendor scope to act under.
export async function loadVendor(req, res, next) {
  try {
    const vendor = await prisma.vendor.findUnique({ where: { ownerUserId: req.user.id } });
    if (!vendor) return next(new ForbiddenError('No vendor account linked to this user'));
    if (vendor.status === 'SUSPENDED') return next(new ForbiddenError('Vendor account suspended'));
    req.vendor = vendor;
    next();
  } catch (err) {
    next(err);
  }
}
