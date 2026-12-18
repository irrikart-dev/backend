import { z } from 'zod';

export const acceptTermsSchema = z.object({
  body: z.object({
    // the Terms/Privacy version shown, e.g. "2026-12-18"
    version: z.string().trim().min(1).max(40),
  }),
});

// phone/email are mirrored from the verified Firebase token, never edited here
export const updateProfileSchema = z.object({
  body: z.object({
    name: z.string().trim().min(1).max(100),
  }),
});
