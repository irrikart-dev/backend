import logger from '../../../common/utils/logger.js';
import { firebaseMessaging } from '../../../config/firebase.js';

// tokens FCM says will never work again — the app was uninstalled or the token rotated
const DEAD_TOKEN_CODES = new Set(['messaging/registration-token-not-registered', 'messaging/invalid-registration-token']);

// notifications.service.js dispatches to this, never touches firebase-admin directly.
// An object (not bare exports) so the order-flow check can stub it.
export const push = {
  // Shown by the OS when the app is closed or backgrounded: high priority so
  // Android Doze doesn't defer it, default sound so neither OS delivers it silently.
  message(tokens, { title, body, data = {} }) {
    return {
      tokens,
      notification: { title, body },
      data,
      android: { priority: 'high', notification: { sound: 'default' } },
      apns: { headers: { 'apns-priority': '10' }, payload: { aps: { sound: 'default' } } },
    };
  },

  /** Sends one notification to many devices. FCM data values must be strings.
   *  dryRun: FCM validates the message and tokens without delivering. */
  async sendToTokens(tokens, { title, body, data = {} }, { dryRun = false } = {}) {
    const result = { sent: 0, failed: 0, deadTokens: [] };
    // FCM caps a multicast at 500 tokens
    for (let i = 0; i < tokens.length; i += 500) {
      const batch = tokens.slice(i, i + 500);
      const res = await firebaseMessaging.sendEachForMulticast(push.message(batch, { title, body, data }), dryRun);
      res.responses.forEach((r, j) => {
        if (r.success) result.sent += 1;
        else {
          result.failed += 1;
          if (DEAD_TOKEN_CODES.has(r.error?.code)) result.deadTokens.push(batch[j]);
          // messaging/third-party-auth-error = APNs key missing/invalid in Firebase
          else logger.warn({ code: r.error?.code }, 'push send failed');
        }
      });
    }
    return result;
  },
};
