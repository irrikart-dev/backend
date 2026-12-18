import * as service from './shipping.service.js';
import * as orders from '../orders/orders.service.js';
import env from '../../config/env.js';
import { asyncHandler } from '../../common/utils/asyncHandler.js';
import { UnauthorizedError } from '../../common/errors/AppError.js';

export const handleWebhook = asyncHandler(async (req, res) => {
  if (env.SHIPROCKET_WEBHOOK_TOKEN) {
    const token = req.header('x-api-key');
    if (token !== env.SHIPROCKET_WEBHOOK_TOKEN) throw new UnauthorizedError('Invalid webhook token');
  }
  const event = await service.recordWebhookEvent(req.body);
  // moves the order along (shipped / delivered) and tells the customer — never throws
  if (event) await orders.applyCourierStatus(event);
  res.json({ success: true });
});
