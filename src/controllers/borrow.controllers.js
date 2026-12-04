import mongoose from "mongoose";
import BorrowRequest from "../models/BorrowRequest.js";
import Product from "../models/products.models.js";

class HttpError extends Error {
  constructor(status, payload) {
    super(payload?.message || "Request failed");
    this.status = status;
    this.payload = payload;
  }
}

// POST /api/v1/auth/borrow
const createBorrowRequest = async (req, res) => {
  try {
    const { items, purpose, expiry } = req.body;
    const userId = req.user._id;

    if (!Array.isArray(items) || items.length === 0) {
      return res.status(400).json({
        success: false,
        message: "At least one item is required.",
        timestamp: new Date().toISOString(),
      });
    }

    for (const item of items) {
      const qty = Number(item.quantityRequested);
      if (!Number.isInteger(qty) || qty <= 0) {
        return res.status(400).json({
          success: false,
          message: "Requested quantity must be a positive integer.",
          timestamp: new Date().toISOString(),
        });
      }

      const product = await Product.findById(item.product);
      if (!product) {
        return res.status(404).json({
          success: false,
          message: "Product not found.",
          timestamp: new Date().toISOString(),
        });
      }
      if (qty > product.quantityAvailable) {
        return res.status(400).json({
          success: false,
          message: `Requested quantity for ${product.name} exceeds available stock (${product.quantityAvailable}).`,
          timestamp: new Date().toISOString(),
        });
      }
    }

    const borrowRequest = await BorrowRequest.create({
      user: userId,
      items,
      ...(purpose && { purpose }),
      ...(expiry && { expiry }),
      status: "pending",
    });

    res.status(201).json({
      success: true,
      data: borrowRequest,
      timestamp: new Date().toISOString(),
    });
  } catch (err) {
    res.status(500).json({
      success: false,
      message: "Failed to create borrow request.",
      timestamp: new Date().toISOString(),
    });
  }
};

// PATCH /api/v1/auth/borrow/:id/approve
const approveBorrowRequest = async (req, res) => {
  const session = await mongoose.startSession();
  try {
    await session.withTransaction(async () => {
      // Atomically claim the request only if it is currently pending or on-hold
      const request = await BorrowRequest.findOneAndUpdate(
        { _id: req.params.id, status: { $in: ["pending", "on-hold"] } },
        { $set: { status: "approved" } },
        { session, new: true }
      );

      if (!request) {
        const existing = await BorrowRequest.findById(req.params.id).session(session);
        if (!existing) {
          throw new HttpError(404, {
            success: false,
            message: "Borrow request not found.",
            timestamp: new Date().toISOString(),
          });
        }
        throw new HttpError(400, {
          success: false,
          message: "Invalid request status.",
          timestamp: new Date().toISOString(),
        });
      }

      for (const item of request.items) {
        const productId = item.product?._id || item.product;
        const requestedQty = Number(item.quantityRequested || 0);

        if (!Number.isInteger(requestedQty) || requestedQty <= 0) {
          throw new HttpError(400, {
            success: false,
            message: "Invalid requested quantity.",
            timestamp: new Date().toISOString(),
          });
        }

        // Atomic conditional stock deduction
        const updatedProduct = await Product.findOneAndUpdate(
          { _id: productId, quantityAvailable: { $gte: requestedQty } },
          { $inc: { quantityAvailable: -requestedQty } },
          { session, new: true }
        );

        if (!updatedProduct) {
          const existingProduct = await Product.findById(productId).session(session);
          if (!existingProduct) {
            throw new HttpError(404, {
              success: false,
              message: "Product not found.",
              timestamp: new Date().toISOString(),
            });
          }
          throw new HttpError(409, {
            success: false,
            message: `Insufficient stock for ${existingProduct.name}.`,
            details: [
              {
                name: existingProduct.name,
                requested: requestedQty,
                available: existingProduct.quantityAvailable,
              },
            ],
            timestamp: new Date().toISOString(),
          });
        }
      }
    });

    res.json({
      success: true,
      message: "Borrow request approved.",
      timestamp: new Date().toISOString(),
    });
  } catch (err) {
    if (err instanceof HttpError) {
      return res.status(err.status).json(err.payload);
    }
    console.error("Approval error:", err);
    res.status(500).json({
      success: false,
      message: "Internal server error during approval.",
      timestamp: new Date().toISOString(),
    });
  } finally {
    await session.endSession();
  }
};

// PATCH /api/v1/auth/:id/return
const requestReturn = async (req, res) => {
  try {
    const { items } = req.body;
    if (!Array.isArray(items) || items.length === 0) {
      return res.status(400).json({
        success: false,
        message: "Invalid items format.",
        timestamp: new Date().toISOString(),
      });
    }

    const request = await BorrowRequest.findById(req.params.id).populate("items.product");
    if (!request || request.status !== "approved") {
      return res.status(400).json({
        success: false,
        message: "Invalid borrow request.",
        timestamp: new Date().toISOString(),
      });
    }

    const pendingUpdates = [];

    for (const submitted of items) {
      const submittedProductId = submitted.product?._id?.toString() || submitted.product?.toString() || "";
      const targetItem = request.items.find(
        (i) => (i.product?._id?.toString() || i.product?.toString() || "") === submittedProductId
      );

      if (!targetItem) {
        return res.status(400).json({
          success: false,
          message: "Submitted item does not belong to this borrow request.",
          timestamp: new Date().toISOString(),
        });
      }

      const requestedQty = Number(submitted.quantityReturned);
      if (!Number.isInteger(requestedQty) || requestedQty <= 0) {
        return res.status(400).json({
          success: false,
          message: "Return quantity must be a positive integer.",
          timestamp: new Date().toISOString(),
        });
      }

      const alreadyReturned = Number(targetItem.quantityReturned || 0);
      const alreadyPending = Number(targetItem.pendingReturn || 0);
      const maxRequestable = Math.max(
        0,
        Number(targetItem.quantityRequested || 0) - alreadyReturned - alreadyPending
      );

      if (requestedQty > maxRequestable) {
        return res.status(400).json({
          success: false,
          message: `Return quantity (${requestedQty}) exceeds remaining returnable quantity (${maxRequestable}).`,
          timestamp: new Date().toISOString(),
        });
      }

      pendingUpdates.push({
        targetItem,
        newPending: alreadyPending + requestedQty,
        condition: submitted.condition || targetItem.condition || "good",
        notes: submitted.notes ?? targetItem.notes ?? "",
      });
    }

    for (const u of pendingUpdates) {
      u.targetItem.pendingReturn = u.newPending;
      u.targetItem.condition = u.condition;
      u.targetItem.notes = u.notes;
    }

    request.returnStatus = "pending";
    request.markModified("items");
    await request.save();

    res.json({
      success: true,
      message: "Return request submitted.",
      timestamp: new Date().toISOString(),
    });
  } catch (err) {
    console.error("Return request error:", err);
    res.status(500).json({
      success: false,
      message: "Return request failed.",
      timestamp: new Date().toISOString(),
    });
  }
};

// PATCH /api/v1/auth/borrow/:id/decline
const declineBorrowRequest = async (req, res) => {
  try {
    const request = await BorrowRequest.findOneAndUpdate(
      { _id: req.params.id, status: { $in: ["pending", "on-hold"] } },
      { $set: { status: "declined" } },
      { new: true }
    );

    if (!request) {
      return res.status(400).json({
        success: false,
        message: "Invalid request.",
        timestamp: new Date().toISOString(),
      });
    }

    res.json({
      success: true,
      message: "Borrow request declined.",
      timestamp: new Date().toISOString(),
    });
  } catch (err) {
    res.status(500).json({
      success: false,
      message: "Decline failed.",
      timestamp: new Date().toISOString(),
    });
  }
};

// DELETE /api/v1/auth/borrow/:id
const deleteBorrowRequest = async (req, res) => {
  const session = await mongoose.startSession();
  try {
    await session.withTransaction(async () => {
      // Atomically claim & delete so concurrent deletes cannot restore stock twice
      const request = await BorrowRequest.findOneAndDelete(
        { _id: req.params.id },
        { session }
      );

      if (!request) {
        throw new HttpError(404, {
          success: false,
          message: "Request not found.",
          timestamp: new Date().toISOString(),
        });
      }

      // Only approved requests deducted stock; pending/on-hold/declined/returned must not restore
      if (request.status === "approved") {
        for (const item of request.items) {
          const productId = item.product?._id || item.product;
          const requested = Number(item.quantityRequested || 0);
          const returned = Number(item.quantityReturned || 0);
          const outstanding = Math.max(0, requested - returned);

          if (outstanding > 0 && productId) {
            await Product.findByIdAndUpdate(
              productId,
              { $inc: { quantityAvailable: outstanding } },
              { session }
            );
          }
        }
      }
    });

    res.json({
      success: true,
      message: "Borrow request deleted.",
      timestamp: new Date().toISOString(),
    });
  } catch (err) {
    if (err instanceof HttpError) {
      return res.status(err.status).json(err.payload);
    }
    console.error("Delete borrow request error:", err);
    res.status(500).json({
      success: false,
      message: "Delete failed.",
      timestamp: new Date().toISOString(),
    });
  } finally {
    await session.endSession();
  }
};

// PATCH /api/v1/auth/borrow/:id/hold
const holdBorrowRequest = async (req, res) => {
  try {
    const request = await BorrowRequest.findOneAndUpdate(
      { _id: req.params.id, status: "pending" },
      { $set: { status: "on-hold" } },
      { new: true }
    );

    if (!request) {
      return res.status(400).json({
        success: false,
        message: "Invalid request.",
        timestamp: new Date().toISOString(),
      });
    }

    res.json({
      success: true,
      message: "Borrow request put on hold.",
      timestamp: new Date().toISOString(),
    });
  } catch (err) {
    res.status(500).json({
      success: false,
      message: "Hold failed.",
      timestamp: new Date().toISOString(),
    });
  }
};

// PATCH /api/v1/auth/borrow/:id/return/direct
const approveReturnDirect = async (req, res) => {
  const session = await mongoose.startSession();
  try {
    await session.withTransaction(async () => {
      // Atomically transition from approved -> returned so concurrent calls cannot restore twice
      const request = await BorrowRequest.findOneAndUpdate(
        { _id: req.params.id, status: "approved" },
        { $set: { status: "returned", returnStatus: "complete" } },
        { session, new: true }
      );

      if (!request) {
        const existing = await BorrowRequest.findById(req.params.id).session(session);
        if (!existing) {
          throw new HttpError(404, {
            success: false,
            message: "Request not found.",
            timestamp: new Date().toISOString(),
          });
        }
        throw new HttpError(400, {
          success: false,
          message: "Only approved borrow requests can be directly returned.",
          timestamp: new Date().toISOString(),
        });
      }

      for (const item of request.items) {
        const productId = item.product?._id || item.product;
        const requested = Number(item.quantityRequested || 0);
        const alreadyReturned = Number(item.quantityReturned || 0);
        const remainingToReturn = Math.max(0, requested - alreadyReturned);

        if (remainingToReturn > 0 && productId) {
          await Product.findByIdAndUpdate(
            productId,
            { $inc: { quantityAvailable: remainingToReturn } },
            { session }
          );
        }
        item.quantityReturned = requested;
        item.pendingReturn = 0;
      }

      request.markModified("items");
      await request.save({ session, validateBeforeSave: false });
    });

    res.json({
      success: true,
      message: "Direct return approved.",
      timestamp: new Date().toISOString(),
    });
  } catch (err) {
    if (err instanceof HttpError) {
      return res.status(err.status).json(err.payload);
    }
    console.error("Direct return error:", err);
    res.status(500).json({
      success: false,
      message: "Return approval failed.",
      timestamp: new Date().toISOString(),
    });
  } finally {
    await session.endSession();
  }
};

// PATCH /api/v1/auth/:id/return/approve
const approveReturn = async (req, res) => {
  const session = await mongoose.startSession();
  let allReturnedResult = false;

  try {
    await session.withTransaction(async () => {
      // Atomically claim the pending return by moving returnStatus from "pending" -> "none" temporarily
      const request = await BorrowRequest.findOneAndUpdate(
        {
          _id: req.params.id,
          status: "approved",
          returnStatus: "pending",
        },
        { $set: { returnStatus: "none" } },
        { session, new: true }
      );

      if (!request) {
        const existing = await BorrowRequest.findById(req.params.id).session(session);
        if (!existing) {
          throw new HttpError(404, {
            success: false,
            message: "Borrow request not found.",
            timestamp: new Date().toISOString(),
          });
        }
        if (existing.status !== "approved") {
          throw new HttpError(400, {
            success: false,
            message: "Invalid borrow request status.",
            timestamp: new Date().toISOString(),
          });
        }
        throw new HttpError(400, {
          success: false,
          message: "No pending return request to approve.",
          timestamp: new Date().toISOString(),
        });
      }

      let anyUpdated = false;

      for (const item of request.items) {
        const productId = item.product?._id || item.product;
        const pendingQty = Number(item.pendingReturn || 0);
        const alreadyReturned = Number(item.quantityReturned || 0);
        const requested = Number(item.quantityRequested || 0);
        const maxReturnable = Math.max(0, requested - alreadyReturned);

        if (pendingQty > maxReturnable) {
          throw new HttpError(400, {
            success: false,
            message: `Pending return quantity (${pendingQty}) exceeds remaining borrowed quantity (${maxReturnable}).`,
            timestamp: new Date().toISOString(),
          });
        }

        if (Number.isInteger(pendingQty) && pendingQty > 0 && productId) {
          await Product.findByIdAndUpdate(
            productId,
            { $inc: { quantityAvailable: pendingQty } },
            { session }
          );

          item.quantityReturned = alreadyReturned + pendingQty;
          item.pendingReturn = 0;
          anyUpdated = true;
        } else {
          item.pendingReturn = 0;
        }
      }

      if (!anyUpdated) {
        throw new HttpError(400, {
          success: false,
          message: "No pending returned items to approve.",
          timestamp: new Date().toISOString(),
        });
      }

      allReturnedResult = request.items.every(
        (item) => Number(item.quantityReturned || 0) >= Number(item.quantityRequested || 0)
      );

      request.returnStatus = allReturnedResult ? "complete" : "partial";
      request.status = allReturnedResult ? "returned" : "approved";
      request.markModified("items");
      await request.save({ session, validateBeforeSave: false });
    });

    res.json({
      success: true,
      message: allReturnedResult
        ? "Return approved and marked as returned."
        : "Partial return approved.",
      timestamp: new Date().toISOString(),
    });
  } catch (err) {
    if (err instanceof HttpError) {
      return res.status(err.status).json(err.payload);
    }
    console.error("Return approval error:", err);
    res.status(500).json({
      success: false,
      message: "Return approval failed.",
      timestamp: new Date().toISOString(),
    });
  } finally {
    await session.endSession();
  }
};

// GET /api/v1/auth/all
const getAllBorrowRequests = async (req, res) => {
  try {
    const requests = await BorrowRequest.find()
      .populate("user")
      .populate("items.product")
      .sort({ createdAt: -1 });

    const formatted = requests.map((req) => ({
      ...req.toObject(),
      requestedAt: req.createdAt,
    }));

    res.json({
      success: true,
      data: formatted,
      timestamp: new Date().toISOString(),
    });
  } catch (err) {
    res.status(500).json({
      success: false,
      message: "Failed to fetch all requests.",
      timestamp: new Date().toISOString(),
    });
  }
};

// GET /api/v1/auth/my
const getMyBorrowRequests = async (req, res) => {
  try {
    const requests = await BorrowRequest.find({ user: req.user._id })
      .populate("items.product")
      .sort({ createdAt: -1 });

    const formatted = requests.map((req) => ({
      ...req.toObject(),
      requestedAt: req.createdAt,
    }));

    res.json({
      success: true,
      data: formatted,
      timestamp: new Date().toISOString(),
    });
  } catch (err) {
    res.status(500).json({
      success: false,
      message: "Failed to fetch requests.",
      timestamp: new Date().toISOString(),
    });
  }
};

// GET /api/v1/auth/borrow/expired-approved
const getExpiredApprovedBorrows = async (req, res) => {
  try {
    const now = new Date();
    const expiredRequests = await BorrowRequest.find({
      status: "approved",
      expiry: { $exists: true, $lt: now },
    })
      .populate("user")
      .populate("items.product");

    res.status(200).json({
      success: true,
      data: expiredRequests,
      timestamp: new Date().toISOString(),
    });
  } catch (err) {
    res.status(500).json({
      success: false,
      message: "Failed to fetch expired borrow requests.",
      timestamp: new Date().toISOString(),
    });
  }
};

export {
  createBorrowRequest,
  approveBorrowRequest,
  requestReturn,
  approveReturn,
  approveReturnDirect,
  declineBorrowRequest,
  deleteBorrowRequest,
  holdBorrowRequest,
  getAllBorrowRequests,
  getMyBorrowRequests,
  getExpiredApprovedBorrows,
};
