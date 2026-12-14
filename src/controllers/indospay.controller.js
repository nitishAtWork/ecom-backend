
const Order = require("../models/Order");
const Product = require("../models/Product");
const Cart = require("../models/Cart");
const User = require("../models/User");

const {
    getIndosPayPayment,
} = require("../services/indospay.service");

const {
    verifyIndosPayWebhook,
} = require("../services/indospay.webhook.service");

const {
    sendPaymentSuccessEmailServ,
    sendAdminPaymentSuccessEmailServ,
} = require("../services/orderEmail.service");


/*
|--------------------------------------------------------------------------
| Clear cart only when it still matches the purchased order
|--------------------------------------------------------------------------
*/

const clearCartIfMatchesOrder = async (order) => {
    const cart = await Cart.findOne({
        user: order.user,
    });

    if (!cart || !cart.items?.length) return;

    const normalizeItems = (items) =>
        items
            .map((item) => ({
                product: String(item.product?._id || item.product),
                quantity: Number(item.quantity),
            }))
            .sort(
                (a, b) =>
                    a.product.localeCompare(b.product) ||
                    a.quantity - b.quantity
            );

    const cartItems = normalizeItems(cart.items);
    const purchasedItems = normalizeItems(order.items);

    const matches =
        cartItems.length === purchasedItems.length &&
        cartItems.every(
            (item, index) =>
                item.product === purchasedItems[index].product &&
                item.quantity === purchasedItems[index].quantity
        );

    if (!matches) {
        console.warn(
            `Cart not cleared for ${order.orderNumber}: cart contents differ from purchased order.`
        );
        return;
    }

    cart.items = [];
    await cart.save();

    console.log(`Cart cleared after IndosPay payment: ${order.orderNumber}`);
};


/*
|--------------------------------------------------------------------------
| Send payment-success emails only once
|--------------------------------------------------------------------------
*/

const sendPaymentNotificationOnce = async (orderId, type) => {
    const isCustomer = type === "customer";

    const sentField = isCustomer
        ? "paymentCustomerEmailSentAt"
        : "paymentAdminEmailSentAt";

    const claimedField = isCustomer
        ? "paymentCustomerEmailClaimedAt"
        : "paymentAdminEmailClaimedAt";

    const staleClaimBefore = new Date(
        Date.now() - 10 * 60 * 1000
    );

    const claimedOrder = await Order.findOneAndUpdate(
        {
            _id: orderId,
            paymentStatus: "PAID",
            [sentField]: null,
            $or: [
                { [claimedField]: null },
                { [claimedField]: { $lt: staleClaimBefore } },
            ],
        },
        {
            $set: {
                [claimedField]: new Date(),
            },
        },
        {
            new: true,
        }
    );

    if (!claimedOrder) return;

    try {
        const customer = await User.findById(
            claimedOrder.user
        ).lean();

        if (isCustomer) {
            if (!customer?.email) {
                throw new Error(
                    "Customer email not found for paid order."
                );
            }

            await sendPaymentSuccessEmailServ({
                email: customer.email,
                name:
                    claimedOrder.shippingAddress?.name ||
                    customer.name ||
                    "Customer",
                order: claimedOrder,
            });
        } else {
            await sendAdminPaymentSuccessEmailServ({
                order: claimedOrder,
                customer,
            });
        }

        await Order.updateOne(
            {
                _id: claimedOrder._id,
                paymentStatus: "PAID",
            },
            {
                $set: {
                    [sentField]: new Date(),
                },
                $unset: {
                    [claimedField]: 1,
                },
            }
        );
    } catch (error) {
        await Order.updateOne(
            {
                _id: claimedOrder._id,
                [sentField]: null,
            },
            {
                $unset: {
                    [claimedField]: 1,
                },
            }
        );

        console.error(
            `IndosPay ${type} email failed for ${claimedOrder.orderNumber}:`,
            error
        );
    }
};


/*
|--------------------------------------------------------------------------
| Finish a successfully paid order
|--------------------------------------------------------------------------
*/

const finishPaidOrder = async (order) => {
    if (order.paymentStatus !== "PAID") {
        order.paymentStatus = "PAID";
        order.paymentPaidAt =
            order.paymentPaidAt || new Date();

        // Never automatically revive a cancelled order.
        if (order.orderStatus !== "CANCELLED") {
            order.orderStatus = "CONFIRMED";
        }

        await order.save();
    }

    await clearCartIfMatchesOrder(order);

    await sendPaymentNotificationOnce(
        order._id,
        "customer"
    );

    await sendPaymentNotificationOnce(
        order._id,
        "admin"
    );
};


/*
|--------------------------------------------------------------------------
| Map IndosPay status to local order payment status
|--------------------------------------------------------------------------
*/

const getLocalPaymentStatus = (providerStatus) => {
    const status = String(providerStatus || "").toLowerCase();

    const statusMap = {
        completed: "PAID",
        expired: "EXPIRED",
        failed: "FAILED",
        cancelled: "CANCELLED",
    };

    return statusMap[status] || null;
};


/*
|--------------------------------------------------------------------------
| Verify provider deal against local order
|--------------------------------------------------------------------------
*/

const validateIndosPayDeal = (providerDeal, order) => {
    if (!providerDeal || providerDeal.success === false) {
        throw new Error("Invalid IndosPay deal response.");
    }

    if (
        String(providerDeal.deal_id) !==
        String(order.paymentOrderId)
    ) {
        throw new Error("IndosPay deal ID does not match the order.");
    }

    if (
        providerDeal.deal_type &&
        providerDeal.deal_type !== "payment"
    ) {
        throw new Error("IndosPay deal is not a payment deal.");
    }

    if (
        Number(providerDeal.amount_inr) !==
        Number(order.totalAmount)
    ) {
        throw new Error(
            `IndosPay amount mismatch for order ${order.orderNumber}.`
        );
    }

    // If IndosPay returns metadata.order_id, verify it too.
    const providerOrderReference =
        providerDeal.metadata?.order_id;

    if (
        providerOrderReference &&
        String(providerOrderReference) !== String(order.orderNumber) &&
        String(providerOrderReference) !== String(order._id)
    ) {
        throw new Error(
            `IndosPay order reference mismatch for ${order.orderNumber}.`
        );
    }

    return true;
};


/*
|--------------------------------------------------------------------------
| Restore stock and mark a terminal payment failure
|--------------------------------------------------------------------------
|
| Only call this after checking the authoritative IndosPay API status.
| Pending/disputed payments must never restore stock.
*/

const restoreOrderStockAndFailPayment = async (
    orderId,
    paymentStatus
) => {
    const allowedStatuses = [
        "FAILED",
        "EXPIRED",
        "CANCELLED",
    ];

    if (!allowedStatuses.includes(paymentStatus)) {
        throw new Error("Invalid terminal payment status.");
    }

    /*
     * Claim the transition atomically. This prevents two concurrent
     * webhook/status requests from restoring the same stock twice.
     */
    const order = await Order.findOneAndUpdate(
        {
            _id: orderId,
            paymentStatus: {
                $nin: [
                    "PAID",
                    "FAILED",
                    "EXPIRED",
                    "CANCELLED",
                ],
            },
        },
        {
            $set: {
                paymentStatus,
                orderStatus: "CANCELLED",
                cancelledAt: new Date(),
            },
        },
        {
            new: true,
        }
    );

    if (!order) {
        // Already processed or order no longer exists.
        return;
    }

    for (const item of order.items) {
        await Product.updateOne(
            {
                _id: item.product,
            },
            {
                $inc: {
                    stock: item.quantity,
                },
            }
        );
    }

    console.log(
        `Stock restored for ${order.orderNumber}. Payment status: ${paymentStatus}`
    );
};


/*
|--------------------------------------------------------------------------
| Reconcile an IndosPay deal
|--------------------------------------------------------------------------
|
| Always fetch the current deal from IndosPay.
| Never trust webhook status alone to confirm an order.
|--------------------------------------------------------------------------
*/

const reconcileIndosPayOrder = async (dealId) => {
    if (!dealId) {
        throw new Error("IndosPay deal ID is required.");
    }

    const order = await Order.findOne({
        paymentOrderId: dealId,
        paymentProvider: "INDOSPAY",
    });

    if (!order) {
        console.warn(
            `IndosPay webhook received for unknown deal: ${dealId}`
        );
        return;
    }

    // Fetch authoritative payment status from IndosPay.
    const providerDeal = await getIndosPayPayment(dealId);

    validateIndosPayDeal(providerDeal, order);

    const providerStatus = String(
        providerDeal.status || ""
    ).toLowerCase();

    /*
     * Only "completed" confirms payment.
     * "verified", "confirmed", "pending_verification",
     * "disputed", and "pending" are not treated as paid.
     */
    if (providerStatus === "completed") {
        if (
            order.orderStatus === "CANCELLED" &&
            order.paymentStatus !== "PAID"
        ) {
            console.error(
                `CRITICAL: IndosPay reports completed for cancelled order ${order.orderNumber}. Manual reconciliation required.`
            );
            return;
        }

        await finishPaidOrder(order);
        return;
    }

    // Do not downgrade an order that is already paid.
    if (order.paymentStatus === "PAID") {
        return;
    }

    const localStatus = getLocalPaymentStatus(providerStatus);

    if (localStatus) {
        await restoreOrderStockAndFailPayment(
            order._id,
            localStatus
        );
        return;
    }

    // Pending, disputed, verified, etc. require no stock/order changes.
    console.log(
        `IndosPay payment is not terminal for ${order.orderNumber}: ${providerStatus}`
    );
};


/*
|--------------------------------------------------------------------------
| GET /api/payments/indospay/:orderId/status
|--------------------------------------------------------------------------
|
| Customer checks their own IndosPay payment status.
*/

const getIndosPayPaymentStatus = async (req, res, next) => {
    try {
        const order = await Order.findOne({
            _id: req.params.orderId,
            user: req.user._id,
        });

        if (!order) {
            const error = new Error("Order not found.");
            error.statusCode = 404;
            throw error;
        }

        if (order.paymentProvider !== "INDOSPAY") {
            const error = new Error(
                "This order does not use IndosPay."
            );
            error.statusCode = 400;
            throw error;
        }

        if (!order.paymentOrderId) {
            const error = new Error(
                "IndosPay deal ID not found for this order."
            );
            error.statusCode = 400;
            throw error;
        }

        await reconcileIndosPayOrder(
            order.paymentOrderId
        );

        const refreshedOrder = await Order.findById(
            order._id
        );

        return res.status(200).json({
            success: true,
            data: {
                orderId: refreshedOrder._id,
                orderNumber: refreshedOrder.orderNumber,
                paymentProvider: refreshedOrder.paymentProvider,
                paymentStatus: refreshedOrder.paymentStatus,
                orderStatus: refreshedOrder.orderStatus,
            },
        });
    } catch (error) {
        next(error);
    }
};


/*
|--------------------------------------------------------------------------
| POST /api/payments/indospay/webhook
|--------------------------------------------------------------------------
|
| Verify signature and reconcile using the IndosPay API.
*/

const indosPayWebhook = async (req, res, next) => {
    try {
        const rawBody =
            req.rawBody ||
            (Buffer.isBuffer(req.body) ? req.body : null);

        if (!rawBody) {
            return res.status(400).json({
                success: false,
                message: "Raw webhook body is required.",
            });
        }

        const isValid = verifyIndosPayWebhook({
            headers: req.headers,
            rawBody,
        });

        if (!isValid) {
            return res.status(401).json({
                success: false,
                message: "Invalid IndosPay webhook signature.",
            });
        }

        let payload = req.body;

        // When express.raw() is used, req.body is a Buffer.
        if (Buffer.isBuffer(payload)) {
            payload = JSON.parse(payload.toString("utf8"));
        }

        if (!payload || typeof payload !== "object") {
            return res.status(400).json({
                success: false,
                message: "Invalid webhook payload.",
            });
        }

        const event = payload.event;
        const dealId = payload.deal_id;

        if (!event || !dealId) {
            return res.status(400).json({
                success: false,
                message: "Webhook event or deal ID is missing.",
            });
        }

        // Ignore payout events; this controller handles customer payments.
        if (
            payload.deal_type === "payout" ||
            event.startsWith("payout.")
        ) {
            return res.status(200).json({
                success: true,
                message: "Payout event ignored.",
            });
        }

        const supportedEvents = [
            "deal.completed",
            "payment.expired",
            "deal.disputed",
            "deal.dispute_cancelled",
            "payment.failed",
        ];

        if (!supportedEvents.includes(event)) {
            return res.status(200).json({
                success: true,
                message: "Webhook event ignored.",
            });
        }

        /*
         * Reconciliation fetches the deal from IndosPay.
         * A webhook event by itself never marks an order as paid.
         */
        await reconcileIndosPayOrder(dealId);

        return res.status(200).json({
            success: true,
            message: "IndosPay webhook processed.",
        });
    } catch (error) {
        /*
         * Returning a non-2xx response allows IndosPay to retry
         * delivery if processing or provider verification fails.
         */
        console.error("IndosPay webhook error:", error);
        return res.status(500).json({
            success: false,
            message: "Webhook processing failed.",
        });
    }
};


module.exports = {
    getIndosPayPaymentStatus,
    indosPayWebhook,
};
