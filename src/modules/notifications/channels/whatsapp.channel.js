import axios from 'axios';
import env from '../../../config/env.js';

// WhatsApp via MSG91 (same account as email). Business-initiated messages must use a
// template Meta has approved; `params` fill its {{1}}, {{2}}… body variables in order.
// swap provider later = rewrite this file only
const client = axios.create({
  baseURL: 'https://api.msg91.com/api/v5/whatsapp',
  headers: { authkey: env.MSG91_AUTH_KEY, 'content-type': 'application/json', accept: 'application/json' },
  timeout: 10000,
});

// Meta rejects template variables containing new lines, tabs or 4+ spaces in a row
const clean = (v) => String(v ?? '-').replace(/[\r\n\t]+/g, ' ').replace(/ {4,}/g, '   ').trim() || '-';

// to: digits with country code, e.g. 919711091823
export const sendTemplate = ({ to, template, language = 'en', params = [] }) =>
  client.post('/whatsapp-outbound-message/bulk/', {
    integrated_number: env.MSG91_WHATSAPP_NUMBER,
    content_type: 'template',
    payload: {
      messaging_product: 'whatsapp',
      type: 'template',
      template: {
        name: template,
        language: { code: language, policy: 'deterministic' },
        namespace: null,
        to_and_components: [
          {
            to: (Array.isArray(to) ? to : [to]).map((n) => String(n).replace(/\D/g, '')),
            components: Object.fromEntries(params.map((v, i) => [`body_${i + 1}`, { type: 'text', value: clean(v) }])),
          },
        ],
      },
    },
  });
