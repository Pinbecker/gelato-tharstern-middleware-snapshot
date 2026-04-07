// horizon-opxml.js
"use strict";

const axios = require("axios");
const querystring = require("querystring");
const HORIZON_TIMEOUT_MS = Number(process.env.HORIZON_TIMEOUT_MS) > 0
  ? Number(process.env.HORIZON_TIMEOUT_MS)
  : 15000;
const HORIZON_LOOKUP_MAX_ATTEMPTS = Number(process.env.HORIZON_LOOKUP_MAX_ATTEMPTS) > 0
  ? Number(process.env.HORIZON_LOOKUP_MAX_ATTEMPTS)
  : 4;
const HORIZON_LOOKUP_BACKOFF_MS = Number(process.env.HORIZON_LOOKUP_BACKOFF_MS) > 0
  ? Number(process.env.HORIZON_LOOKUP_BACKOFF_MS)
  : 500;

// Horizon OPXML integration used by the middleware.

function isAxiosTimeoutError(err) {
  return err?.code === "ECONNABORTED";
}

function buildTimeoutMessage(target, timeoutMs) {
  return `[Timeout] ${target} timed out after ${timeoutMs}ms`;
}

function waitMs(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function requireEnv(name) {
  const v = process.env[name];
  if (!v) throw new Error(`Missing required env var: ${name}`);
  return v;
}

function isEnabled() {
  return String(process.env.ENABLE_HORIZON || "").toLowerCase() === "true";
}

function basicAuthHeader(user, pass) {
  const token = Buffer.from(`${user}:${pass}`, "ascii").toString("base64");
  return { Authorization: `Basic ${token}` };
}

function xmlEscape(s) {
  if (s === null || s === undefined) return "";
  return String(s)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&apos;");
}

function buildAddressXml(addr, countryCode) {
  const line1 = xmlEscape(addr.addressLine1 || "");
  const line2 = xmlEscape(addr.addressLine2 || "");
  const line3 = xmlEscape(addr.addressLine3 || "");
  const town = xmlEscape(addr.town || "");
  const county = xmlEscape(addr.county || "");
  const postcode = xmlEscape(addr.postcode || "");

  return `
<Address>
  <AddressLine>${line1}</AddressLine>
  <AddressLine>${line2}</AddressLine>
  <AddressLine>${line3}</AddressLine>
  <City>${town}</City>
  <State>${county}</State>
  <PostCode>${postcode}</PostCode>
  <Country Code="${xmlEscape(countryCode)}">${xmlEscape(countryCode)}</Country>
</Address>`.trim();
}

async function getTraderByCodeV1(baseUrl, headers, traderCode) {
  const url = `${baseUrl}/api/Trader/GetTraderByCode/${encodeURIComponent(traderCode)}?version=v1`;
  let resp;
  try {
    resp = await axios.get(url, { headers, timeout: HORIZON_TIMEOUT_MS });
  } catch (err) {
    if (isAxiosTimeoutError(err)) {
      throw new Error(buildTimeoutMessage("Horizon trader lookup", HORIZON_TIMEOUT_MS), { cause: err });
    }
    throw err;
  }

  // Horizon V1 sometimes returns JSON as a string.
  const data = resp.data;
  let obj = data;

  if (typeof data === "string") {
    try {
      obj = JSON.parse(data);
    } catch (err) {
      throw new Error(
        `Failed to parse V1 trader response as JSON string. First 200 chars: ${String(data).slice(0, 200)}`,
        { cause: err }
      );
    }
  }

  if (!obj || !obj.ID) {
    throw new Error(`V1 trader lookup returned no ID for code "${traderCode}"`);
  }

  return {
    id: Number(obj.ID),
    code: obj.Code || traderCode,
    name: obj.Name || "",
    address1: obj.Address1 || "",
    address2: obj.Address2 || "",
    address3: obj.Address3 || "",
    town: obj.Town || "",
    county: obj.County || "",
    postcode: obj.PostCode || ""
  };
}

async function getCustomerAddressesV2(baseUrl, headers, customerId) {
  const url = `${baseUrl}/api/v2/CustomerAddresses?customerId=${encodeURIComponent(customerId)}&limit=100&offset=0&version=v2`;
  let resp;
  try {
    resp = await axios.get(url, { headers, timeout: HORIZON_TIMEOUT_MS });
  } catch (err) {
    if (isAxiosTimeoutError(err)) {
      throw new Error(buildTimeoutMessage("Horizon customer address lookup", HORIZON_TIMEOUT_MS), { cause: err });
    }
    throw err;
  }
  const data = resp.data;

  const list = Array.isArray(data?.responseData) ? data.responseData : [];
  return list;
}

async function findOrderByCustomerReferenceV2(baseUrl, headers, { customerReference, customerId }) {
  const url =
    `${baseUrl}/api/v2/Orders` +
    `?customerReference=${encodeURIComponent(customerReference)}` +
    (customerId ? `&customerId=${encodeURIComponent(customerId)}` : "") +
    `&limit=1&offset=0&version=v2`;

  let resp;
  try {
    resp = await axios.get(url, { headers, timeout: HORIZON_TIMEOUT_MS });
  } catch (err) {
    if (isAxiosTimeoutError(err)) {
      throw new Error(buildTimeoutMessage("Horizon order lookup", HORIZON_TIMEOUT_MS), { cause: err });
    }
    throw err;
  }
  const data = resp.data;
  const statusCode = Number.isInteger(resp?.status) ? resp.status : 200;

  const list = Array.isArray(data?.responseData) ? data.responseData : [];
  if (list.length < 1) {
    return {
      order: null,
      statusCode
    };
  }

  return {
    order: list[0],
    statusCode
  };
}

async function findOrderByCustomerReferenceWithPolling(baseUrl, headers, { customerReference, customerId }) {
  for (let attempt = 1; attempt <= HORIZON_LOOKUP_MAX_ATTEMPTS; attempt += 1) {
    const found = await findOrderByCustomerReferenceV2(baseUrl, headers, { customerReference, customerId });
    if (found?.order) return found;
    if (attempt < HORIZON_LOOKUP_MAX_ATTEMPTS) {
      await waitMs(HORIZON_LOOKUP_BACKOFF_MS * attempt);
    }
  }
  return null;
}

function selectMainAddress(addresses) {
  const main = addresses.find(a => a && a.mainAddress === true);
  if (main) return main;
  if (addresses.length > 0) return addresses[0];
  return null;
}

function buildOpxml({
  traderCode,
  traderName,
  buyersOrderNumber,
  invoiceParty,
  deliveryParty,
  invoiceAddress,
  deliveryAddress,
  dummyProductCode,
  lineDescription,
  deliveryInformation,
  countryCode
}) {
  const orderDate = new Date().toISOString().slice(0, 10);

  const invoiceAddressXml = buildAddressXml(invoiceAddress, countryCode);
  const deliveryAddressXml = buildAddressXml(deliveryAddress, countryCode);

  return `<?xml version="1.0" encoding="iso-8859-1"?>
<Order>
  <OrderReferences>
    <BuyersOrderNumber>${xmlEscape(buyersOrderNumber)}</BuyersOrderNumber>
  </OrderReferences>

  <AdditionalOrderReferences>
    <OrderReference></OrderReference>
  </AdditionalOrderReferences>

  <OrderDate>${orderDate}</OrderDate>

  <Buyer>
    <BuyerReferences>
      <SuppliersCodeForBuyer>${xmlEscape(traderCode)}</SuppliersCodeForBuyer>
    </BuyerReferences>
    <Party>${xmlEscape(traderName)}</Party>
    ${invoiceAddressXml}
    <Contact>
      <Name>Gelato Middleware</Name>
      <Email>gelato.middleware@tbsg.co.uk</Email>
    </Contact>
  </Buyer>

  <InvoiceTo>
    <Party>${xmlEscape(invoiceParty)}</Party>
    ${invoiceAddressXml}
  </InvoiceTo>

  <Delivery>
    <DeliverTo>
      <Party>${xmlEscape(deliveryParty)}</Party>
      ${deliveryAddressXml}
    </DeliverTo>
    <DeliveryInformation>${xmlEscape(deliveryInformation)}</DeliveryInformation>
  </Delivery>

  <OrderLine>
    <LineNumber>1</LineNumber>
    <Product>
      <SuppliersProductCode>${xmlEscape(dummyProductCode)}</SuppliersProductCode>
      <Description>${xmlEscape(lineDescription)}</Description>
    </Product>
    <Quantity>
      <Amount>1</Amount>
    </Quantity>
    <Price>
      <UnitPrice>0.00</UnitPrice>
      <LineTax>
        <TaxRate>0</TaxRate>
        <TaxValue>0.00</TaxValue>
      </LineTax>
    </Price>
  </OrderLine>
</Order>`;
}

async function postOpxmlV1(baseUrl, headers, opxml) {
  const url = `${baseUrl}/api/OPXMLOrder/PostOPXMLOrder?version=v1`;

  const encoded = querystring.escape(opxml);

  const body = { urlEncodedOrderXml: encoded };

  let resp;
  try {
    resp = await axios.post(url, body, {
      headers: { ...headers, "Content-Type": "application/json" },
      timeout: HORIZON_TIMEOUT_MS,
      validateStatus: status => status >= 200 && status < 600
    });
  } catch (err) {
    if (isAxiosTimeoutError(err)) {
      throw new Error(buildTimeoutMessage("Horizon OPXML order post", HORIZON_TIMEOUT_MS), { cause: err });
    }
    throw err;
  }

  if (resp.status !== 204) {
    const detail = resp.data ? JSON.stringify(resp.data).slice(0, 2000) : "";
    throw new Error(`Horizon OPXML failed. HTTP ${resp.status}. ${detail}`);
  }

  return true;
}

async function createHorizonOrderFromGelato({ traderCode, buyersOrderNumber, lineDescription, deliveryInformation }) {
  if (!isEnabled()) {
    return { enabled: false, status: "skipped" };
  }

  const baseUrl = requireEnv("HORIZON_BASEURL").replace(/\/+$/, "");
  const user = requireEnv("HORIZON_USER");
  const pass = requireEnv("HORIZON_PASS");
  const dummyProductCode = requireEnv("HORIZON_DUMMY_PRODUCT");
  const countryCode = process.env.HORIZON_COUNTRY_CODE || "GB";

  const headers = basicAuthHeader(user, pass);

  // Resolve trader code to customer identity details.
  const trader = await getTraderByCodeV1(baseUrl, headers, traderCode);

  // Load customer addresses and prefer the configured main address.
  const addresses = await getCustomerAddressesV2(baseUrl, headers, trader.id);
  let main = selectMainAddress(addresses);

  // Fallback to V1 trader address when V2 has no entries.
  if (!main) {
    main = {
      id: trader.id,
      code: trader.code,
      name: trader.name,
      addressLine1: trader.address1,
      addressLine2: trader.address2,
      addressLine3: trader.address3,
      town: trader.town,
      county: trader.county,
      postcode: trader.postcode,
      mainAddress: true,
      billingAddress: true,
      deliveryAddress: true
    };
  }

  const invoiceParty = main.name || trader.name || trader.code;
  const deliveryParty = invoiceParty;

  // Recovery safety: if this reference already exists, do not post OPXML again.
  const existingLookup = await findOrderByCustomerReferenceV2(baseUrl, headers, {
    customerReference: buyersOrderNumber,
    customerId: trader.id
  });
  const existing = existingLookup?.order || null;

  if (existing?.reference) {
    return {
      enabled: true,
      status: "created",
      customerId: trader.id,
      mainAddressId: main.id,
      sordRef: existing.reference,
      orderId: existing.id || null,
      newlyCreated: false,
      creationConfirmedStatusCode: existingLookup?.statusCode ?? null
    };
  }

  const opxml = buildOpxml({
    traderCode,
    traderName: trader.name || traderCode,
    buyersOrderNumber,
    invoiceParty,
    deliveryParty,
    invoiceAddress: main,
    deliveryAddress: main,
    dummyProductCode,
    lineDescription,
    deliveryInformation: deliveryInformation || "Created by Gelato middleware",
    countryCode
  });

  await postOpxmlV1(baseUrl, headers, opxml);

  // Resolve created order reference with bounded polling for eventual consistency.
  const foundLookup = await findOrderByCustomerReferenceWithPolling(baseUrl, headers, {
    customerReference: buyersOrderNumber,
    customerId: trader.id
  });

  const found = foundLookup?.order || null;
  const sordRef = found?.reference || null;
  const orderId = found?.id || null;

  if (!sordRef) {
    throw new Error(
      `Horizon OPXML posted (204) but SORD reference lookup failed. ` +
      `No order found for customerReference="${buyersOrderNumber}" customerId=${trader.id} ` +
      `after ${HORIZON_LOOKUP_MAX_ATTEMPTS} lookup attempts`
    );
  }

  return {
    enabled: true,
    status: "created",
    customerId: trader.id,
    mainAddressId: main.id,
    sordRef,
    orderId,
    newlyCreated: true,
    creationConfirmedStatusCode: foundLookup?.statusCode ?? null
  };
}

module.exports = {
  createHorizonOrderFromGelato
};
