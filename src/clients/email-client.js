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

async function sendSmtpMail({ subject, text, html, from, to }) {
  const host = getRequiredEnv("SMTP_HOST");
  const port = getNumberEnv("SMTP_PORT", 587);
  const user = getRequiredEnv("SMTP_USERNAME");
  const pass = getRequiredEnv("SMTP_PASSWORD");
  const resolvedFrom = from || getRequiredEnv("SMTP_FROM_ADDRESS");
  const resolvedTo = to || getRequiredEnv("SMTP_TO_ADDRESS");
  const timeoutMs = getNumberEnv("SMTP_TIMEOUT_MS", 10000);

  const transporter = nodemailer.createTransport({
    host,
    port,
    secure: false,
    requireTLS: true,
    auth: {
      user,
      pass
    },
    connectionTimeout: timeoutMs,
    greetingTimeout: timeoutMs,
    socketTimeout: timeoutMs,
    tls: {
      minVersion: "TLSv1.2"
    }
  });

  try {
    return await transporter.sendMail({
      from: resolvedFrom,
      to: resolvedTo,
      subject,
      text,
      html
    });
  } finally {
    if (typeof transporter.close === "function") {
      transporter.close();
    }
  }
}

module.exports = {
  sendSmtpMail
};