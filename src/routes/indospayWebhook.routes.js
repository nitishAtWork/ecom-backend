
const express = require("express");
const router = express.Router();

const {
    indosPayWebhook,
} = require("../controllers/indospay.controller");

if (typeof indosPayWebhook !== "function") {
    throw new Error(
        "indosPayWebhook is not exported from indospay.controller.js"
    );
}

router.post(
    "/",
    express.raw({
        type: "application/json",
        limit: "1mb",
    }),
    indosPayWebhook
);

module.exports = router;
