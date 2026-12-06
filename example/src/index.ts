import { createAppIntentsRuntime } from "@avasapp/react-native-app-intents";

import { Order, openOrder, openSavedOrder } from "./orders.intents.js";

export { Order, openOrder, openSavedOrder };

export const exampleIntents = [openOrder, openSavedOrder] as const;
export const exampleRuntime = createAppIntentsRuntime({
  scheme: "example",
  intents: exampleIntents,
});

export function registerExampleRuntime(
  onOrderOpen: (orderNumber: string) => void,
  onSavedOrderOpen?: (order: { customer: string; id: number; number: string }) => void,
): () => void {
  const unsubscribeOrder = exampleRuntime.onIntent(openOrder, ({ orderNumber }) => {
    onOrderOpen(orderNumber);
  });
  const unsubscribeSavedOrder = onSavedOrderOpen
    ? exampleRuntime.onIntent(openSavedOrder, ({ order }) => {
        onSavedOrderOpen(order);
      })
    : () => {};

  return () => {
    unsubscribeOrder();
    unsubscribeSavedOrder();
  };
}
