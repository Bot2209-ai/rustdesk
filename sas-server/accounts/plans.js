// What each plan includes. 0 means "no limit". Keep in step with PLANS in the
// website's src/config.js.
export const PLANS = {
  free: { name: 'Free', devices: 3, seats: 1, addressBook: 3, audit: false, settings: false, sharing: false },
  pro: { name: 'Pro', devices: 100, seats: 1, addressBook: 0, audit: true, settings: true, sharing: false },
  team: { name: 'Team', devices: 0, seats: 1, addressBook: 0, audit: true, settings: true, sharing: true },
  msp: { name: 'MSP', devices: 0, seats: 3, addressBook: 0, audit: true, settings: true, sharing: true },
};

export const isPlan = (p) => Object.hasOwn(PLANS, p);

// Stripe keeps retrying a failed card while a subscription is past_due, so the
// customer keeps the plan until Stripe gives up.
export const PAID_STATUSES = ['active', 'trialing', 'past_due'];

// Settings an owner can manage centrally. Everything else is refused, so the
// server can never be used to change a computer's password or server address.
const yesNo = ['Y', 'N'];
export const SETTINGS = {
  'enable-keyboard': yesNo,
  'enable-clipboard': yesNo,
  'enable-file-transfer': yesNo,
  'enable-audio': yesNo,
  'enable-camera': yesNo,
  'enable-terminal': yesNo,
  'enable-tunnel': yesNo,
  'enable-remote-restart': yesNo,
  'enable-record-session': yesNo,
  'enable-block-input': yesNo,
  'enable-privacy-mode': yesNo,
  'enable-remote-printer': yesNo,
  'allow-remote-config-modification': yesNo,
  'allow-auto-disconnect': yesNo,
  'auto-disconnect-timeout': ['5', '10', '15', '30', '60'],
  'approve-mode': ['password', 'click', 'password-click'],
};
