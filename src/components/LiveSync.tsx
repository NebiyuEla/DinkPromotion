"use client";

import { useEffect } from "react";

type OrderSnapshot = {
  id: string;
  status: string;
  providerStatus?: string | null;
  startCount?: string | null;
  remains?: string | null;
  updatedAt?: string;
};

function orderSignature(orders: OrderSnapshot[]) {
  return JSON.stringify(orders.map((order) => [
    order.id,
    order.status,
    order.providerStatus || "",
    order.startCount || "",
    order.remains || "",
    order.updatedAt || "",
  ]));
}

function ordersRefreshButton() {
  return document.querySelector<HTMLButtonElement>(".v3-page-actions button.v3-secondary");
}

export function LiveSync() {
  useEffect(() => {
    let stopped = false;
    let ordersTimer: number | undefined;
    let ordersBusy = false;
    let ordersVisible = false;
    let lastOrdersSignature: string | null = null;

    const pollOrders = async () => {
      if (stopped) return;
      const refreshButton = ordersRefreshButton();
      const nowVisible = Boolean(refreshButton);

      if (!nowVisible) {
        ordersVisible = false;
        lastOrdersSignature = null;
      } else if (!ordersVisible) {
        ordersVisible = true;
        lastOrdersSignature = null;
        if (refreshButton && !refreshButton.disabled) refreshButton.click();
      }

      if (nowVisible && navigator.onLine && document.visibilityState === "visible" && !ordersBusy) {
        ordersBusy = true;
        try {
          const response = await fetch("/api/orders", { cache: "no-store", credentials: "same-origin" });
          if (response.ok) {
            const data = await response.json() as { orders?: OrderSnapshot[] };
            const signature = orderSignature(data.orders || []);
            if (lastOrdersSignature === null) {
              lastOrdersSignature = signature;
            } else if (signature !== lastOrdersSignature) {
              const button = ordersRefreshButton();
              if (button && !button.disabled) {
                lastOrdersSignature = signature;
                button.click();
              }
            }
          }
        } catch {
          // Keep the current order list and retry on the next cycle.
        } finally {
          ordersBusy = false;
        }
      }

      ordersTimer = window.setTimeout(pollOrders, nowVisible ? 5000 : 1500);
    };

    ordersTimer = window.setTimeout(pollOrders, 900);

    return () => {
      stopped = true;
      if (ordersTimer) window.clearTimeout(ordersTimer);
    };
  }, []);

  return null;
}
