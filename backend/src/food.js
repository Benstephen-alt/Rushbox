import { restaurantPublished, productConfirmed, validMenuPrice } from "./menu-import.js";
import { vendorOpen } from "./vendor-hours.js";

export function quoteFood(state, payload) {
  const requestedItems = payload.items ?? [{ productId: payload.productId, quantity: 1 }];

  if (
    !Array.isArray(requestedItems) ||
    requestedItems.length === 0 ||
    requestedItems.length > 30
  ) {
    throw new Error("Add between 1 and 30 menu items to your cart");
  }

  let selectedVendor;
  const productIds = new Set();
  const items = requestedItems.map((requestedItem) => {
    if (
      !requestedItem ||
      !Number.isInteger(requestedItem.quantity) ||
      requestedItem.quantity < 1 ||
      requestedItem.quantity > 20
    ) {
      throw new Error("Item quantities must be whole numbers between 1 and 20");
    }

    const vendor = state.vendors.find((candidate) =>
      candidate.items.some((product) => product.id === requestedItem.productId),
    );
    const product = vendor?.items.find(
      (candidate) => candidate.id === requestedItem.productId,
    );

    if (
      !product ||
      !restaurantPublished(vendor) ||
      !productConfirmed(product) ||
      product.hidden === true ||
      product.available === false ||
      !vendorOpen(vendor)
    ) {
      throw new Error("A menu item is no longer available");
    }
    if (selectedVendor && selectedVendor.id !== vendor.id) {
      throw new Error("Choose items from one restaurant per order");
    }
    const variation = product.variations?.length
      ? product.variations.find((option) => option.id === requestedItem.variationId)
      : null;
    if (
      (product.variations?.length &&
        (!variation ||
          variation.available === false ||
          !validMenuPrice(variation.price))) ||
      (!product.variations?.length && requestedItem.variationId)
    )
      throw new Error("Select an available menu portion");
    const unitPrice = variation ? variation.price : product.price;
    const lineId = product.id + (variation ? ":" + variation.id : "");
    if (productIds.has(lineId)) {
      throw new Error("Each menu item should appear once in your cart");
    }

    selectedVendor = vendor;
    productIds.add(lineId);
    return {
      productId: product.id,
      ...(variation
        ? { variationId: variation.id, variationLabel: variation.label }
        : {}),
      name: product.name + (variation ? " — " + variation.label : ""),
      quantity: requestedItem.quantity,
      unitPrice,
      total: unitPrice * requestedItem.quantity,
    };
  });

  const subtotal = items.reduce((total, item) => total + item.total, 0);
  const deliveryFee =
    (selectedVendor.deliveryPricing?.base ?? state.pricing.base) +
    5 * (selectedVendor.deliveryPricing?.perKm ?? state.pricing.perKm);
  const serviceFee = selectedVendor.deliveryPricing?.service ?? state.pricing.service;

  return {
    vendorId: selectedVendor.id,
    vendorName: selectedVendor.name,
    pickup: selectedVendor.address || selectedVendor.name,
    ...(selectedVendor.location ? { pickupCoordinates: selectedVendor.location } : {}),
    vendorCommissionRate: selectedVendor.commissionRate || 0,
    items,
    subtotal,
    deliveryFee,
    serviceFee,
    fee: deliveryFee + serviceFee,
    total: subtotal + deliveryFee + serviceFee,
    distanceKm: 5,
    distanceSource: "provisional",
  };
}
