
const express = require("express");
const router = express.Router();

const {
    getIndosPayPaymentStatus,
    indosPayWebhook,
} = require("../controllers/indospay.controller");

const {
    authenticate,
} = require("../middleware/auth.middleware");

/*
|--------------------------------------------------------------------------
| Customer IndosPay payment status
|--------------------------------------------------------------------------
*/

router.get(
    "/:orderId/status",
    authenticate,
    getIndosPayPaymentStatus
);

/*
|--------------------------------------------------------------------------
| Public IndosPay webhook
|--------------------------------------------------------------------------
|
| No authentication middleware here.
| Webhook signature is verified inside the controller.
|
*/

router.post(
    "/webhook",
    express.raw({
        type: "application/json",
        limit: "1mb",
    }),
    indosPayWebhook
);

module.exports = router;
