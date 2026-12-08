import { prisma } from "../../config/db.js";
import { sendSms } from "../sms/sms.service.js";
import type { LowStockEvent } from "./stock.service.js";

export async function alertManagersForLowStock(events: LowStockEvent[], sentById: number) {
  if (events.length === 0) return;
  try {
    const managers = await prisma.user.findMany({
      where: { role: "MANAGER", isActive: true, phone: { not: null } },
      select: { phone: true },
    });
    const recipients = [...new Set(managers.map(m => m.phone?.trim()).filter((phone): phone is string => !!phone))];
    if (recipients.length === 0) {
      console.warn("Low-stock SMS not sent: no active Manager has a phone number configured.");
      return;
    }

    const branches = await prisma.branch.findMany({
      where: { id: { in: [...new Set(events.map(e => e.branchId))] } },
      select: { id: true, name: true },
    });
    const branchNames = new Map(branches.map(branch => [branch.id, branch.name]));
    const details = events.slice(0, 5).map(event =>
      `${event.productName} at ${branchNames.get(event.branchId) ?? `branch ${event.branchId}`}: ${event.quantity} left (min ${event.threshold})`,
    );
    if (events.length > details.length) details.push(`and ${events.length - details.length} more item(s)`);
    const content = `Low stock alert: ${details.join("; ")}`;

    for (const to of recipients) {
      try {
        await sendSms({ to, content, purpose: "LOW_STOCK", sentById });
      } catch (error) {
        console.error("Could not record low-stock SMS alert", error);
      }
    }
  } catch (error) {
    console.error("Could not prepare low-stock SMS alert", error);
  }
}
