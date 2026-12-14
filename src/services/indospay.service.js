
const API_BASE = (
    process.env.INDOSPAY_BASE_URL ||
    "https://edxhhzzwnxapcjmfvald.supabase.co/functions/v1"
).replace(/\/+$/, "");

const API_KEY = process.env.INDOSPAY_API_KEY;

const indosPayRequest = async (
    method,
    endpoint,
    payload = null
) => {
    if (!API_KEY) {
        throw new Error("IndosPay API key is not configured.");
    }

    const headers = {
        "x-api-key": API_KEY,
    };

    if (payload !== null) {
        headers["Content-Type"] = "application/json";
    }

    let response;

    try {
        response = await fetch(`${API_BASE}${endpoint}`, {
            method,
            headers,
            ...(payload !== null
                ? { body: JSON.stringify(payload) }
                : {}),
            signal: AbortSignal.timeout(15000),
        });
    } catch (cause) {
        const error = new Error(
            "Could not connect to IndosPay. Payment status may need reconciliation."
        );

        error.statusCode = 502;
        error.cause = cause;

        throw error;
    }

    let result;

    try {
        result = await response.json();
    } catch {
        result = null;
    }

    if (!response.ok || result?.success === false) {
        const error = new Error(
            result?.error ||
            "IndosPay request failed."
        );

        error.statusCode = response.status || 502;
        error.retryAfter = response.headers.get("retry-after");
        error.providerResponse = result;

        throw error;
    }

    return result;
};


/*
 * Create IndosPay payment deal.
 */
const createIndosPayPayment = async ({
    amount,
    customerName,
    customerEmail,
    orderId,
    metadata = {},
}) => {
    if (
        typeof orderId !== "string" ||
        !orderId.trim()
    ) {
        throw new Error("A unique local order reference is required.");
    }

    if (
        typeof customerName !== "string" ||
        !customerName.trim()
    ) {
        throw new Error("Customer name is required for IndosPay.");
    }

    if (
        typeof customerEmail !== "string" ||
        !customerEmail.trim()
    ) {
        throw new Error("Customer email is required for IndosPay.");
    }

    const parsedAmount = Number(amount);
    
    if (
        !Number.isFinite(parsedAmount) ||
        parsedAmount < 2 ||
        parsedAmount > 10000000 ||
        !Number.isInteger(parsedAmount)
    ) {
        throw new Error(
            "IndosPay instant payments require a whole-rupee amount between ₹2 and ₹1 crore."
        );
    }

    const payload = {
        amount_inr: parsedAmount,
        end_user_name: customerName.trim(),
        end_user_email: customerEmail.trim(),
        metadata: {
            ...metadata,
            order_id: orderId.trim(),
        },
    };

    const data = await indosPayRequest(
        "POST",
        "/api-create-payment",
        payload
    );

    if (
        !data?.success ||
        typeof data.deal_id !== "string" ||
        !data.deal_id ||
        typeof data.payment_url !== "string" ||
        !data.payment_url
    ) {
        const error = new Error(
            "IndosPay returned an incomplete payment response."
        );

        error.statusCode = 502;
        throw error;
    }

    const paymentUrl = new URL(data.payment_url);

    if (paymentUrl.protocol !== "https:") {
        throw new Error(
            "IndosPay returned an invalid payment URL."
        );
    }

    if (
        Number(data.amount_inr) !== parsedAmount
    ) {
        throw new Error(
            "IndosPay returned a mismatched payment amount."
        );
    }

    return data;
};


/*
 * Fetch authoritative payment status.
 */
const getIndosPayPayment = async (dealId) => {
    if (
        typeof dealId !== "string" ||
        !/^[A-Za-z0-9_-]+$/.test(dealId)
    ) {
        throw new Error("Invalid IndosPay deal ID.");
    }

    const query = new URLSearchParams({
        deal_id: dealId,
    });

    return indosPayRequest(
        "GET",
        `/api-get-deal?${query.toString()}`
    );
};


module.exports = {
    createIndosPayPayment,
    getIndosPayPayment,
};
