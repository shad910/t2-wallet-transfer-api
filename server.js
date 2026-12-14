const express = require('express');
const mongoose = require('mongoose');
const Wallet = require('./models/Wallet');
const Transaction = require('./models/Transaction');

const app = express();
app.use(express.json());

// Replace with real auth middleware in production
app.use((req, res, next) => {
  if (req.headers['x-user-id']) {
    req.user = { id: req.headers['x-user-id'] };
  }
  next();
});

app.post('/api/wallet/transfer', async (req, res) => {
  const fromUserId = req.user?.id || req.body.fromUserId;
  const { toUserId, amount } = req.body;
  const idempotencyKey = req.header('Idempotency-Key');

  if (!idempotencyKey) {
    return res.status(400).json({ message: 'Idempotency-Key header is required' });
  }

  if (!fromUserId || !toUserId || typeof amount !== 'number' || amount <= 0) {
    return res.status(400).json({ message: 'Valid sender, toUserId, and positive amount are required' });
  }

  if (fromUserId === toUserId) {
    return res.status(400).json({ message: 'Cannot transfer to the same wallet' });
  }

  // 1. Return existing transaction result if Idempotency-Key was already processed
  const existingTx = await Transaction.findOne({ idempotencyKey });
  if (existingTx) {
    const statusCode = existingTx.status === 'success' ? 200 : 400;
    return res.status(statusCode).json({
      transaction: existingTx,
      idempotentReplay: true,
    });
  }

  const session = await mongoose.startSession();

  try {
    let resultPayload;
    let httpStatus = 200;

    await session.withTransaction(async () => {
      // Double-check inside transaction in case two identical keys raced
      const txInsideSession = await Transaction.findOne({ idempotencyKey }).session(session);
      if (txInsideSession) {
        httpStatus = txInsideSession.status === 'success' ? 200 : 400;
        resultPayload = { transaction: txInsideSession, idempotentReplay: true };
        return;
      }

      const senderWallet = await Wallet.findOne({ userId: fromUserId }).session(session);
      const recipientWallet = await Wallet.findOne({ userId: toUserId }).session(session);

      if (!senderWallet || !recipientWallet) {
        const failedTx = await Transaction.create(
          [
            {
              from: fromUserId,
              to: toUserId,
              amount,
              status: 'failed',
              idempotencyKey,
            },
          ],
          { session }
        );
        httpStatus = 400;
        resultPayload = { message: 'Sender or recipient wallet not found', transaction: failedTx[0] };
        return;
      }

      if (senderWallet.balance < amount) {
        const failedTx = await Transaction.create(
          [
            {
              from: fromUserId,
              to: toUserId,
              amount,
              status: 'failed',
              idempotencyKey,
            },
          ],
          { session }
        );
        httpStatus = 400;
        resultPayload = { message: 'Insufficient balance', transaction: failedTx[0] };
        return;
      }

      // Debit sender & credit recipient atomically within the session
      await Wallet.updateOne(
        { _id: senderWallet._id, balance: { $gte: amount } },
        { $inc: { balance: -amount } },
        { session }
      );

      await Wallet.updateOne(
        { _id: recipientWallet._id },
        { $inc: { balance: amount } },
        { session }
      );

      const [successTx] = await Transaction.create(
        [
          {
            from: fromUserId,
            to: toUserId,
            amount,
            status: 'success',
            idempotencyKey,
          },
        ],
        { session }
      );

      httpStatus = 200;
      resultPayload = { message: 'Transfer successful', transaction: successTx };
    });

    return res.status(httpStatus).json(resultPayload);
  } catch (err) {
    // Handle unique idempotencyKey race if a duplicate key committed concurrently
    if (err.code === 11000 && err.keyPattern?.idempotencyKey) {
      const existingTx = await Transaction.findOne({ idempotencyKey });
      if (existingTx) {
        const statusCode = existingTx.status === 'success' ? 200 : 400;
        return res.status(statusCode).json({
          transaction: existingTx,
          idempotentReplay: true,
        });
      }
    }

    console.error('Transfer error:', err);
    return res.status(500).json({ message: 'Internal server error' });
  } finally {
    await session.endSession();
  }
});

const PORT = process.env.PORT || 3000;
const MONGO_URI = process.env.MONGO_URI || 'mongodb://127.0.0.1:27017/wallet_db?replicaSet=rs0';

mongoose
  .connect(MONGO_URI)
  .then(() => {
    console.log('Connected to MongoDB');
    app.listen(PORT, () => console.log(`Server running on port ${PORT}`));
  })
  .catch((err) => {
    console.error('MongoDB connection error:', err);
    process.exit(1);
  });