function isAxiosTimeoutError(err) {
  return err?.code === "ECONNABORTED";
}

function buildTimeoutMessage(target, timeoutMs) {
  return `[Timeout] ${target} timed out after ${timeoutMs}ms`;
}

module.exports = {
  isAxiosTimeoutError,
  buildTimeoutMessage
};
