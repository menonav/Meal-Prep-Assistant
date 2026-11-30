import Stripe from "stripe";
import { NextResponse } from "next/server";
import { getAuth } from "../../../../lib/auth/server";
import { hasPremiumAccess } from "../../../../lib/app-data";

import { plusPriceId } from "../../../../lib/plus-price";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function POST(request) {
  let user;
  try {
    const { data, error } = await getAuth().getSession({ query: { disableCookieCache: "true" } });
    if (error) return NextResponse.json({ error: "Could not verify your session." }, { status: 503 });
    if (!data?.user?.id) return NextResponse.json({ error: "Please log in again." }, { status: 401 });
    user = data.user;
  } catch {
    return NextResponse.json({ error: "Account access is temporarily unavailable." }, { status: 503 });
  }

  try {
    if (await hasPremiumAccess(user)) return NextResponse.json({ error: "Premium is already active on your account." }, { status: 409 });
  } catch {
    return NextResponse.json({ error: "Database access is not configured yet." }, { status: 503 });
  }
  if (!process.env.STRIPE_SECRET_KEY) {
    return NextResponse.json({ error: "Stripe checkout is not configured yet." }, { status: 503 });
  }
  const priceId = plusPriceId();

  try {
    const stripe = new Stripe(process.env.STRIPE_SECRET_KEY);
    const origin = new URL(request.url).origin;
    const metadata = { userId: String(user.id), userEmail: String(user.email || "") };
    const session = await stripe.checkout.sessions.create({
      mode: "subscription",
      line_items: [{
        quantity: 1,
        price: priceId,
      }],
      customer_email: user.email,
      metadata,
      subscription_data: { metadata },
      success_url: `${origin}/payment/success?session_id={CHECKOUT_SESSION_ID}`,
      cancel_url: `${origin}/planner?payment=cancelled`,
    });
    if (!session.url) return NextResponse.json({ error: "Stripe didn’t return a checkout page. Please try again." }, { status: 502 });
    return NextResponse.json({ url: session.url });
  } catch (failure) {
    const allowedTypes = new Set([
      "StripeAuthenticationError", "StripePermissionError", "StripeInvalidRequestError",
      "StripeConnectionError", "StripeAPIError", "StripeRateLimitError",
    ]);
    const allowedCodes = new Set([
      "resource_missing", "api_key_expired", "account_invalid",
      "platform_account_required", "livemode_mismatch", "url_invalid",
      "parameter_invalid_empty", "parameter_invalid_integer",
    ]);
    const type = allowedTypes.has(failure?.type) ? failure.type : "unknown";
    const code = allowedCodes.has(failure?.code) ? failure.code : "unknown";
    const param = ["line_items[0][price]", "success_url", "cancel_url", "customer_email"].includes(failure?.param)
      ? failure.param : "other";
    // Log only allowlisted classifications, never Stripe's raw message or credentials.
    console.error("[stripe-checkout]", { type, code, param });
    let message = "Couldn’t start checkout. Please try again.";
    if (type === "StripeAuthenticationError" || code === "api_key_expired") {
      message = "Checkout configuration error: Stripe rejected the API key. Reference AUTH.";
    } else if (type === "StripePermissionError") {
      message = "Checkout configuration error: the Stripe key lacks permission. Reference PERMISSION.";
    } else if (code === "resource_missing") {
      message = "Checkout configuration error: Stripe could not find a required resource. Check the price ID, account, and test/live mode. Reference RESOURCE.";
    } else if (code === "livemode_mismatch") {
      message = "Checkout configuration error: Stripe test and live settings do not match. Reference MODE.";
    } else if (param === "success_url" || param === "cancel_url" || code === "url_invalid") {
      message = "Checkout configuration error: Stripe rejected a return URL. Reference URL.";
    } else if (type === "StripeInvalidRequestError") {
      message = "Checkout configuration error: Stripe rejected the checkout settings. Reference REQUEST.";
    } else if (type === "StripeConnectionError" || type === "StripeAPIError" || type === "StripeRateLimitError") {
      message = "Stripe is temporarily unavailable. Try again shortly. Reference CONNECTION.";
    }
    return NextResponse.json({ error: message }, { status: 502 });
  }
}
