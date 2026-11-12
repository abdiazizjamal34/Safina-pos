const router = require("express").Router();
const { PrismaClient } = require("@prisma/client");
const { verifyToken, requireRoles } = require("../middleware/auth");
const { validateUUIDParam } = require("../middleware/validate");
const prisma = new PrismaClient();
const kdsAccess = requireRoles("ADMIN", "MANAGER", "KITCHEN", "BAR");

const canManageStation = (role, station) =>
  role === "ADMIN" || role === "MANAGER" || role === station;

router.param("id", validateUUIDParam());
router.param("ticketId", validateUUIDParam("ticketId"));
router.param("lineId", validateUUIDParam("lineId"));

// router.get("/tickets", verifyToken, kdsAccess, async (req, res) => {
//   try {
//     const tickets = await prisma.kdsTicket.findMany({
//       where: {
//         order: {
//           organizationId: req.user.organizationId,
//           status: { in: ["SENT_TO_KITCHEN", "READY"] },
//         },
//       },
//       include: {
//         order: {
//           include: {
//             lines: { include: { product: true } },
//             table: true,
//             customers: true,
//           },
//         },
//       },
//       orderBy: { createdAt: "asc" },
//     });

//     // 👇 Send raw tickets. Let the frontend calculate the difference.
//     res.json(tickets);
//   } catch (e) {
//     console.error("KDS ERROR:", e);
//     res.status(500).json({ error: "Something went wrong" });
//   }
// });

router.get("/tickets", verifyToken, kdsAccess, async (req, res) => {
  try {
    const tickets = await prisma.kdsTicket.findMany({
      where: {
        order: {
          organizationId: req.user.organizationId,
          status: { in: ["SENT_TO_KITCHEN", "READY"] },
        },
      },
      include: {
        order: {
          include: {
            lines: { include: { product: true } },
            table: true,
            customers: true,
          },
        },
      },
      orderBy: { createdAt: "asc" },
    });

    const processedTickets = tickets.map((ticket) => {
      const snapshot =
        ticket.lineSnapshot ||
        (ticket.isAddon ? ticket.addonLines : null) ||
        ticket.order.lines.filter((line) => line.kdsStation === ticket.station);

      return {
        ...ticket,
        order: { ...ticket.order, lines: snapshot },
      };
    });

    res.json(processedTickets);
  } catch (e) {
    console.error("KDS ERROR:", e);
    res.status(500).json({ error: "Something went wrong" });
  }
});
router.put("/tickets/:id/stage", verifyToken, kdsAccess, async (req, res) => {
  try {
    const { stage } = req.body;

    // --------------------------------------------------
    // 1. Find ticket
    // --------------------------------------------------
    const ticket = await prisma.kdsTicket.findFirst({
      where: {
        id: req.params.id,
        order: {
          organizationId: req.user.organizationId,
        },
      },
    });

    if (!ticket) {
      return res.status(404).json({
        error: "Ticket not found",
      });
    }

    // --------------------------------------------------
    // 2. Check station permission
    // --------------------------------------------------
    if (!canManageStation(req.user.role, ticket.station)) {
      return res.status(403).json({
        error: `Only ${ticket.station.toLowerCase()} staff can update this ticket`,
      });
    }

    // --------------------------------------------------
    // 3. Determine next stage
    // --------------------------------------------------
    let nextStage = stage;

    if (!nextStage) {
      nextStage = ticket.stage === "TO_COOK" ? "PREPARING" : "COMPLETED";
    }

    // --------------------------------------------------
    // 4. Validate stage
    // --------------------------------------------------
    if (!["TO_COOK", "PREPARING", "COMPLETED"].includes(nextStage)) {
      return res.status(400).json({
        error: "Invalid KDS stage",
      });
    }

    // --------------------------------------------------
    // 5 & 6 & 7. Transaction: Update ticket, update items, update order
    // --------------------------------------------------
    const updated = await prisma.$transaction(async (tx) => {
      // 5. Update ticket stage
      const ticketResult = await tx.kdsTicket.update({
        where: {
          id: req.params.id,
        },
        data: {
          stage: nextStage,
        },
        include: {
          order: {
            include: {
              lines: {
                include: {
                  product: true,
                },
              },
              table: true,
              customers: true,
            },
          },
        },
      });

      // 5b. THE FIX: If marked as COMPLETED, mark all associated items as DONE
      if (nextStage === "COMPLETED") {
        await tx.orderLine.updateMany({
          where: {
            orderId: ticketResult.orderId,
            kdsStation: ticketResult.station, // Only complete items for this specific station
          },
          data: {
            kdsStatus: "DONE",
          },
        });

        // Update the local response object so the frontend gets the updated items immediately
        ticketResult.order.lines = ticketResult.order.lines.map((line) => {
          if (line.kdsStation === ticketResult.station) {
            return { ...line, kdsStatus: "DONE" };
          }
          return line;
        });

        const snapshot = ticketResult.lineSnapshot || ticketResult.addonLines;
        if (Array.isArray(snapshot)) {
          await tx.kdsTicket.update({
            where: { id: ticketResult.id },
            data: {
              lineSnapshot: snapshot.map((line) => ({
                ...line,
                kdsStatus: "DONE",
              })),
            },
          });
          ticketResult.lineSnapshot = snapshot.map((line) => ({
            ...line,
            kdsStatus: "DONE",
          }));
        }
      }

      // 6. Determine overall order status
      const allTickets = await tx.kdsTicket.findMany({
        where: {
          orderId: ticketResult.orderId,
        },
      });

      const orderStatus =
        allTickets.length > 0 &&
        allTickets.every((item) => item.stage === "COMPLETED")
          ? "READY"
          : "SENT_TO_KITCHEN";

      // 7. Update order status
      await tx.order.update({
        where: {
          id: ticketResult.orderId,
        },
        data: {
          status: orderStatus,
        },
      });

      ticketResult.order.status = orderStatus;

      return ticketResult;
    });

    const updatedSnapshot =
      updated.lineSnapshot ||
      (updated.isAddon ? updated.addonLines : null);
    if (Array.isArray(updatedSnapshot)) {
      updated.order.lines = updatedSnapshot;
    }

    // --------------------------------------------------
    // 8. Notify KDS
    // --------------------------------------------------
    const io = req.app.get("io");

    if (io) {
      io.to(`kds-room-${req.user.organizationId}`).emit("ticket-updated", {
        source: "KDS",
        reason: "STAGE_UPDATED",
        tickets: [updated],
      });
    }

    // --------------------------------------------------
    // 9. Return updated ticket
    // --------------------------------------------------
    res.json(updated);
  } catch (e) {
    console.error("KDS stage update error:", e);

    res.status(500).json({
      error: "Something went wrong",
    });
  }
});

router.put(
  "/tickets/:ticketId/items/:lineId/done",
  verifyToken,
  kdsAccess,
  async (req, res) => {
    try {
      const ticket = await prisma.kdsTicket.findFirst({
        where: {
          id: req.params.ticketId,
          order: { organizationId: req.user.organizationId },
        },
      });
      if (!ticket) return res.status(404).json({ error: "Ticket not found" });
      if (!canManageStation(req.user.role, ticket.station)) {
        return res.status(403).json({
          error: `Only ${ticket.station.toLowerCase()} staff can update this ticket`,
        });
      }

      const currentLine = await prisma.orderLine.findFirst({
        where: {
          id: req.params.lineId,
          orderId: ticket.orderId,
          kdsStation: ticket.station,
        },
      });
      const snapshot = ticket.lineSnapshot || ticket.addonLines;
      const snapshotLine = Array.isArray(snapshot)
        ? snapshot.find((item) => item.id === req.params.lineId)
        : null;
      const line =
        currentLine ||
        (snapshotLine &&
          (await prisma.orderLine.findFirst({
            where: {
              orderId: ticket.orderId,
              productId: snapshotLine.productId,
              kdsStation: ticket.station,
            },
          })));
      if (!line) return res.status(404).json({ error: "Order line not found" });

      const nextStatus = line.kdsStatus === "DONE" ? "PENDING" : "DONE";

      const updatedLine = await prisma.orderLine.update({
        where: { id: line.id },
        data: { kdsStatus: nextStatus },
      });

      if (Array.isArray(snapshot)) {
        const updatedSnapshot = snapshot.map((item) =>
          item.id === (snapshotLine?.id || req.params.lineId)
            ? { ...item, kdsStatus: nextStatus }
            : item,
        );
        await prisma.kdsTicket.update({
          where: { id: ticket.id },
          data: { lineSnapshot: updatedSnapshot },
        });
      }

      const io = req.app.get("io");
      io.to(`kds-room-${req.user.organizationId}`).emit("item-status-updated", {
        ticketId: req.params.ticketId,
        lineId: req.params.lineId,
        kdsStatus: nextStatus,
      });
      res.json(updatedLine);
    } catch (e) {
      res.status(500).json({ error: "Something went wrong" });
    }
  },
);

module.exports = router;
