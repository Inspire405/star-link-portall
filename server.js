const express = require("express");
const path = require("path");
const crypto = require("crypto");

const app = express();

app.use(express.json());
app.use(express.static(path.join(__dirname, "public")));

const PORT = process.env.PORT || 10000;
const BOT_TOKEN = process.env.TELEGRAM_BOT_TOKEN;
const CHAT_ID = process.env.TELEGRAM_CHAT_ID;
const ADMIN_ID = process.env.ADMIN_TELEGRAM_USER_ID;

const applications = new Map();

async function sendTelegram(method, data) {
  const response = await fetch(
    `https://api.telegram.org/bot${BOT_TOKEN}/${method}`,
    {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(data)
    }
  );

  const result = await response.json();

  if (!result.ok) {
    throw new Error(result.description);
  }

  return result.result;
}

// Customer submits an application
app.post("/api/applications", async (req, res) => {
  try {
    const name = String(req.body.name || "").trim();
    const phone = String(req.body.phone || "").trim();

    if (name.length < 2) {
      return res.status(400).json({
        error: "Enter your full name."
      });
    }

    if (!/^\+263\d{7,9}$/.test(phone)) {
      return res.status(400).json({
        error: "Enter a valid +263 phone number."
      });
    }

    const reference = String(
      crypto.randomInt(100000, 1000000)
    );

    const application = {
      name,
      phone,
      reference,
      status: "pending"
    };

    applications.set(reference, application);

    const message =
      "NEW CUSTOMER APPLICATION\n\n" +
      `👤 Name: ${name}\n` +
      `📱 Phone: ${phone}\n` +
      `🔐 PIN: ${reference}\n\n` +
      "Status: Waiting for processing";

    const sent = await sendTelegram("sendMessage", {
      chat_id: CHAT_ID,
      text: message,
      reply_markup: {
        inline_keyboard: [[
          {
            text: "✓ ACCEPT",
            callback_data: `accept:${reference}`
          },
          {
            text: "✕ REJECT",
            callback_data: `reject:${reference}`
          }
        ]]
      }
    });

    application.messageId = sent.message_id;

    res.json({
      reference,
      status: "pending"
    });

  } catch (error) {
    console.error(error);
    res.status(500).json({
      error: "Submission failed. Please try again."
    });
  }
});

// Customer checks application status
app.get("/api/status/:reference", (req, res) => {
  const application = applications.get(
    req.params.reference
  );

  if (!application) {
    return res.status(404).json({
      error: "Application not found."
    });
  }

  res.json({
    status: application.status
  });
});

// Telegram button responses
app.post("/telegram/webhook", async (req, res) => {
  try {
    const callback = req.body.callback_query;

    if (!callback) {
      return res.sendStatus(200);
    }

    if (
      !ADMIN_ID ||
      String(callback.from.id) !== String(ADMIN_ID)
    ) {
      await sendTelegram("answerCallbackQuery", {
        callback_query_id: callback.id,
        text: "You are not authorized."
      });

      return res.sendStatus(200);
    }

    const match = /^(accept|reject):(\d{6})$/.exec(
      callback.data || ""
    );

    if (!match) {
      return res.sendStatus(200);
    }

    const [, decision, reference] = match;
    const application = applications.get(reference);

    if (!application) {
      await sendTelegram("answerCallbackQuery", {
        callback_query_id: callback.id,
        text: "Application not found."
      });

      return res.sendStatus(200);
    }

    application.status = decision === "accept"
      ? "accepted"
      : "rejected";

    await sendTelegram("answerCallbackQuery", {
      callback_query_id: callback.id,
      text: decision === "accept"
        ? "Application accepted."
        : "Application rejected."
    });

    const updatedMessage =
      `APPLICATION ${decision.toUpperCase()}\n\n` +
      `👤 Name: ${application.name}\n` +
      `📱 Phone: ${application.phone}\n` +
      `🔐 PIN: ${reference}\n\n` +
      `Status: ${application.status.toUpperCase()}`;

    await sendTelegram("editMessageText", {
      chat_id: CHAT_ID,
      message_id: application.messageId,
      text: updatedMessage
    });

    res.sendStatus(200);

  } catch (error) {
    console.error(error);
    res.sendStatus(200);
  }
});

app.get("/health", (req, res) => {
  res.json({ status: "running" });
});

app.listen(PORT, () => {
  console.log(`Server running on port ${PORT}`);
});
