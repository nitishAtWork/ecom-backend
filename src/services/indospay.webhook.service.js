
const crypto = require("crypto");

const WEBHOOK_SECRET = process.env.INDOSPAY_WEBHOOK_SECRET;

const verifyIndosPayWebhook = ({
    headers,
    rawBody,
}) => {
    if (
        !WEBHOOK_SECRET ||
        !Buffer.isBuffer(rawBody)
    ) {
        return false;
    }

    const timestamp = headers["x-webhook-timestamp"];
    const actualSignature = headers["x-webhook-signature"];
    const webhookId = headers["x-webhook-id"];
    const webhookEvent = headers["x-webhook-event"];

    if (
        typeof timestamp !== "string" ||
        !/^\d{10}$/.test(timestamp) ||
        typeof actualSignature !== "string" ||
        typeof webhookId !== "string" ||
        !webhookId.trim() ||
        typeof webhookEvent !== "string"
    ) {
        return false;
    }

    // Reject stale or future-dated requests.
    const timestampSeconds = Number(timestamp);
    const nowSeconds = Math.floor(Date.now() / 1000);

    if (
        nowSeconds - timestampSeconds > 300 ||
        timestampSeconds - nowSeconds > 30
    ) {
        return false;
    }

    // Expected format: sha256=<64 hexadecimal characters>
    if (!/^sha256=[a-f0-9]{64}$/i.test(actualSignature)) {
        return false;
    }

    const expectedSignature =
        "sha256=" +
        crypto
            .createHmac("sha256", WEBHOOK_SECRET)
            .update(
                timestamp + "." + rawBody.toString("utf8")
            )
            .digest("hex");

    const supplied = Buffer.from(actualSignature, "utf8");
    const expected = Buffer.from(expectedSignature, "utf8");

    if (supplied.length !== expected.length) {
        return false;
    }

    if (!crypto.timingSafeEqual(supplied, expected)) {
        return false;
    }

    // Ensure header and payload event match.
    let payload;

    try {
        payload = JSON.parse(rawBody.toString("utf8"));
    } catch {
        return false;
    }

    if (
        !payload ||
        payload.event !== webhookEvent ||
        typeof payload.deal_id !== "string" ||
        !payload.deal_id
    ) {
        return false;
    }

    return true;
};

module.exports = {
    verifyIndosPayWebhook,
};
