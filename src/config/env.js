import 'dotenv/config';

// single source of truth for env vars — nothing else in the codebase touches process.env directly
export default {
  NODE_ENV: process.env.NODE_ENV || 'development',
  PORT: process.env.PORT || 4000,
  DATABASE_URL: process.env.DATABASE_URL,
  DIRECT_URL: process.env.DIRECT_URL,

  SENTRY_DSN: process.env.SENTRY_DSN,

  PAYMENT_PROVIDER: process.env.PAYMENT_PROVIDER || 'razorpay',

  // checkout / order rules
  // prepaid only by decision (24 Oct 2026) — COD stays off unless explicitly turned on
  COD_ENABLED: process.env.COD_ENABLED === 'true',
  // largest order total (₹) that may be paid cash on delivery
  COD_MAX_ORDER_AMOUNT: Number(process.env.COD_MAX_ORDER_AMOUNT || 5000),
  // how long after placing an order the customer may still cancel it themselves
  ORDER_CANCEL_WINDOW_HOURS: Number(process.env.ORDER_CANCEL_WINDOW_HOURS || 24),
  // an unpaid online order holds its stock this long before it's auto-cancelled
  ORDER_PAYMENT_TIMEOUT_MINUTES: Number(process.env.ORDER_PAYMENT_TIMEOUT_MINUTES || 30),
  // days after delivery a customer may still ask to return/replace an order
  RETURN_WINDOW_DAYS: Number(process.env.RETURN_WINDOW_DAYS || 7),

  RAZORPAY_KEY_ID: process.env.RAZORPAY_KEY_ID,
  RAZORPAY_KEY_SECRET: process.env.RAZORPAY_KEY_SECRET,
  RAZORPAY_WEBHOOK_SECRET: process.env.RAZORPAY_WEBHOOK_SECRET,

  SHIPROCKET_API_EMAIL: process.env.SHIPROCKET_API_EMAIL,
  SHIPROCKET_API_PASSWORD: process.env.SHIPROCKET_API_PASSWORD,
  // exact "Pickup Location" nickname set up in Shiprocket's dashboard —
  // every create-order call must reference it by this exact string
  SHIPROCKET_PICKUP_LOCATION: process.env.SHIPROCKET_PICKUP_LOCATION,
  // optional shared secret — set the same value as the webhook's custom header
  // in Shiprocket's dashboard (Settings > API > Webhooks) to verify callers
  SHIPROCKET_WEBHOOK_TOKEN: process.env.SHIPROCKET_WEBHOOK_TOKEN,

  FIREBASE_PROJECT_ID: process.env.FIREBASE_PROJECT_ID,
  FIREBASE_CLIENT_EMAIL: process.env.FIREBASE_CLIENT_EMAIL,
  FIREBASE_PRIVATE_KEY: process.env.FIREBASE_PRIVATE_KEY,

  MSG91_AUTH_KEY: process.env.MSG91_AUTH_KEY,
  MSG91_EMAIL_DOMAIN: process.env.MSG91_EMAIL_DOMAIN,
  // sender address — must sit on MSG91_EMAIL_DOMAIN
  MSG91_EMAIL_FROM: process.env.MSG91_EMAIL_FROM || `no-reply@${process.env.MSG91_EMAIL_DOMAIN}`,
  // generic MSG91 template for order/return/refund emails — vars: name, title, body, order_number.
  // Unset = push and in-app notifications only.
  MSG91_TEMPLATE_TRANSACTIONAL: process.env.MSG91_TEMPLATE_TRANSACTIONAL,
  // MSG91 template for the staff bulk-enquiry alert — vars: item (subject), name, description
  MSG91_TEMPLATE_BULK_ORDERS: process.env.MSG91_TEMPLATE_BULK_ORDERS,

  // WhatsApp sender number connected in MSG91 (digits with country code, e.g. 919XXXXXXXXX)
  MSG91_WHATSAPP_NUMBER: process.env.MSG91_WHATSAPP_NUMBER,
  // approved MSG91/Meta template for the bulk enquiry alert — 6 body variables:
  // {{1}} customer, {{2}} phone, {{3}} email, {{4}} product, {{5}} quantity, {{6}} requirements
  MSG91_WHATSAPP_TEMPLATE_RFQ: process.env.MSG91_WHATSAPP_TEMPLATE_RFQ,

  // who hears about a new bulk enquiry. Comma-separated lists. Email goes through the
  // MSG91_TEMPLATE_BULK_ORDERS template; WhatsApp needs the two settings above.
  RFQ_NOTIFY_EMAILS: (process.env.RFQ_NOTIFY_EMAILS ?? process.env.RFQ_NOTIFY_EMAIL ?? 'support@irrikart.com')
    .split(',').map((s) => s.trim()).filter(Boolean),
  RFQ_NOTIFY_WHATSAPP: (process.env.RFQ_NOTIFY_WHATSAPP ?? '919711091823')
    .split(',').map((s) => s.replace(/\D/g, '')).filter(Boolean),

  STORAGE_PROVIDER: process.env.STORAGE_PROVIDER || 'supabase',

  SUPABASE_URL: process.env.SUPABASE_URL,
  SUPABASE_SECRET_KEY: process.env.SUPABASE_SECRET_KEY,
  SUPABASE_STORAGE_BUCKET: process.env.SUPABASE_STORAGE_BUCKET || 'irrikart-uploads',
};
