// @ts-check
// Only evidence of a pre-dispatch refusal is a negative receipt. An API
// error after an attempted dispatch cannot be retried as a rejection.
/** @param {{gatewayRejected?:boolean,message?:string,reason?:string}} error */
export function deliveryOutcome(error) {
  return error.gatewayRejected === true ||
    (error.message === "ONEBOT_REJECTED" && error.reason !== "GATEWAY_TIMEOUT")
    ? "failed"
    : "unknown";
}
