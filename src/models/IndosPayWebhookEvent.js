
const mongoose = require("mongoose");

const indosPayWebhookEventSchema = new mongoose.Schema(
    {
        webhookId: {
            type: String,
            required: true,
            unique: true,
            index: true,
        },

        event: {
            type: String,
            required: true,
        },

        dealId: {
            type: String,
            required: true,
            index: true,
        },

        payload: {
            type: mongoose.Schema.Types.Mixed,
            required: true,
        },

        status: {
            type: String,
            enum: [
                "PENDING",
                "PROCESSING",
                "PROCESSED",
                "FAILED",
            ],
            default: "PENDING",
        },

        attempts: {
            type: Number,
            default: 0,
        },

        lastError: {
            type: String,
            default: null,
        },

        processedAt: {
            type: Date,
            default: null,
        },
    },
    {
        timestamps: true,
    }
);

module.exports = mongoose.model(
    "IndosPayWebhookEvent",
    indosPayWebhookEventSchema
);
