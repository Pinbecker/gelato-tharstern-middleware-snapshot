const express = require("express");

function rawBodyJson() {
  return express.json({
    verify: (req, _res, buf) => {
      req.rawBody = Buffer.from(buf);
    }
  });
}

module.exports = {
  rawBodyJson
};
