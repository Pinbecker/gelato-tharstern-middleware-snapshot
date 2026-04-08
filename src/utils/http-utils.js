function isAxiosTimeoutError(err) {
  return err?.code === "ECONNABORTED" || err?.code === "ETIMEDOUT";
}

function buildTimeoutMessage(target, timeoutMs) {
  return `[Timeout] ${target} timed out after ${timeoutMs}ms`;
}

module.exports = {
  isAxiosTimeoutError,
  buildTimeoutMessage
};
