const nodemailer = require("nodemailer");

function getRequiredEnv(name) {
  const value = String(process.env[name] || "").trim();
  if (!value) {
    throw new Error(`Missing required env var: ${name}`);
  }
  return value;
}

function getNumberEnv(name, defaultValue) {
  const value = Number(process.env[name]);
  return value > 0 ? value : defaultValue;
}

let _transporter = null;
let _transporterConfigKey = null;

function getOrCreateTransporter() {
  const host = getRequiredEnv("SMTP_HOST");
  const port = getNumberEnv("SMTP_PORT", 587);
  const user = getRequiredEnv("SMTP_USERNAME");
  const pass = getRequiredEnv("SMTP_PASSWORD");
  const timeoutMs = getNumberEnv("SMTP_TIMEOUT_MS", 10000);

  const configKey = `${host}:${port}:${user}`;
  if (_transporter && _transporterConfigKey === configKey) {
    return _transporter;
  }

  if (_transporter && typeof _transporter.close === "function") {
    _transporter.close();
  }

  _transporter = nodemailer.createTransport({
    host,
    port,
    secure: false,
    requireTLS: true,
    auth: { user, pass },
    pool: true,
    maxConnections: 3,
    connectionTimeout: timeoutMs,
    greetingTimeout: timeoutMs,
    socketTimeout: timeoutMs,
    tls: {
      minVersion: "TLSv1.2"
    }
  });
  _transporterConfigKey = configKey;

  return _transporter;
}

async function sendSmtpMail({ subject, text, html, from, to }) {
  const resolvedFrom = from || getRequiredEnv("SMTP_FROM_ADDRESS");
  const resolvedTo = to || getRequiredEnv("SMTP_TO_ADDRESS");
  const transporter = getOrCreateTransporter();

  return transporter.sendMail({
    from: resolvedFrom,
    to: resolvedTo,
    subject,
    text,
    html
  });
}

module.exports = {
  sendSmtpMail
};