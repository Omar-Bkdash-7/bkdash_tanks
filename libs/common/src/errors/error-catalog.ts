/**
 * The error catalog (docs/tasks/m7.md M7.6): every stable error `code` the
 * gateway can answer with, its HTTP status, and its English and Arabic
 * messages.
 *
 * The `code` is the machine key the Flutter app branches on and translates
 * with; the Arabic message here is the reference translation (the app may
 * carry its own copy, but this is the source of truth). `message` on the wire
 * stays English so logs and support see one wording.
 *
 * Adding a code: add it here AND in the catalog table of
 * `docs/api/openapi.md`. The gateway uses this table when it maps a service
 * refusal to HTTP (`http/refusals.ts`) and when a schema fails validation
 * (`http/zod-validation.pipe.ts`), so a refusal code missing here still
 * answers, but with a generic derived message and status 422.
 */

export interface ErrorCatalogEntry {
  /** HTTP status the code answers with. */
  readonly status: number;
  /** English message shown on the wire. */
  readonly en: string;
  /** Reference Arabic translation for the app. */
  readonly ar: string;
}

export const ERROR_CATALOG = {
  // --- Request validation (400): the body/query/header did not match ------
  body_validation: {
    status: 400,
    en: 'Body failed schema validation',
    ar: 'فشل جسم الطلب في التحقق',
  },
  query_validation: {
    status: 400,
    en: 'Query failed schema validation',
    ar: 'فشل معاملات الاستعلام في التحقق',
  },
  path_validation: {
    status: 400,
    en: 'A path parameter is invalid',
    ar: 'معامل مسار غير صالح',
  },
  header_validation: {
    status: 400,
    en: 'A required header is missing or invalid',
    ar: 'عنوان مطلوب مفقود أو غير صالح',
  },

  // --- Identity and rate limiting ----------------------------------------
  missing_token: {
    status: 401,
    en: 'Missing bearer token',
    ar: 'لم يتم إرسال رمز الوصول',
  },
  invalid_token: {
    status: 401,
    en: 'Invalid or revoked access token',
    ar: 'رمز الوصول غير صالح أو ملغى',
  },
  expired_token: {
    status: 401,
    en: 'Access token expired',
    ar: 'انتهت صلاحية رمز الوصول',
  },
  invalid_code: {
    status: 401,
    en: 'Invalid or expired code',
    ar: 'الرمز غير صالح أو منتهي الصلاحية',
  },
  customer_required: {
    status: 401,
    en: 'A signed-in customer is required',
    ar: 'يلزم تسجيل دخول عميل',
  },
  otp_locked: {
    status: 429,
    en: 'Too many attempts, request a new code',
    ar: 'محاولات كثيرة جدًا، اطلب رمزًا جديدًا',
  },
  forbidden: {
    status: 403,
    en: 'The caller does not have the required permission',
    ar: 'ليس لدى المُتصل الصلاحية المطلوبة',
  },
  account_not_deletable: {
    status: 403,
    en: 'This account cannot be deleted from the customer app',
    ar: 'لا يمكن حذف هذا الحساب من تطبيق العميل',
  },
  rate_limited: {
    status: 429,
    en: 'Too many attempts, please try again later',
    ar: 'تمّت العديد من المحاولات، حاول لاحقًا',
  },
  route_budget_spent: {
    status: 429,
    en: 'Route budget spent for this window',
    ar: 'نفدت ميزانية هذا المسار لهذه النافذة',
  },
  registration_budget_spent: {
    status: 429,
    en: 'Registration budget spent for this window',
    ar: 'نفدت ميزانية التسجيل لهذه النافذة',
  },

  // --- Not found (404) ----------------------------------------------------
  record_not_found: {
    status: 404,
    en: 'No matching resource',
    ar: 'لا يوجد مورد مطابق',
  },
  not_found: {
    status: 404,
    en: 'No matching resource',
    ar: 'لا يوجد مورد مطابق',
  },
  customer_not_found: {
    status: 404,
    en: 'Customer not found',
    ar: 'العميل غير موجود',
  },
  supplier_not_found: {
    status: 404,
    en: 'Supplier not found',
    ar: 'المورد غير موجود',
  },
  item_not_found: {
    status: 404,
    en: 'Item not found',
    ar: 'الصنف غير موجود',
  },
  invoice_not_found: {
    status: 404,
    en: 'Invoice not found',
    ar: 'الفاتورة غير موجودة',
  },
  order_not_found: {
    status: 404,
    en: 'Order not found',
    ar: 'الطلب غير موجود',
  },
  payment_not_found: {
    status: 404,
    en: 'Payment not found',
    ar: 'الدفعة غير موجودة',
  },
  return_not_found: {
    status: 404,
    en: 'Return not found',
    ar: 'الإرجاع غير موجود',
  },
  transfer_not_found: {
    status: 404,
    en: 'Transfer not found',
    ar: 'التحويل غير موجود',
  },
  worker_not_found: {
    status: 404,
    en: 'Worker not found',
    ar: 'العامل غير موجود',
  },
  user_not_found: {
    status: 404,
    en: 'User not found',
    ar: 'المستخدم غير موجود',
  },
  period_not_found: {
    status: 404,
    en: 'Payroll period not found',
    ar: 'فترة الرواتب غير موجودة',
  },
  unknown_customer: {
    status: 404,
    en: 'Unknown customer',
    ar: 'عميل غير معروف',
  },

  // --- Conflict (409): the request clashes with the stored state ----------
  duplicate_sku: {
    status: 409,
    en: 'The SKU is already used',
    ar: 'رمز الصنف مُستخدم بالفعل',
  },
  duplicate_barcode: {
    status: 409,
    en: 'The barcode is already used',
    ar: 'الباركود مُستخدم بالفعل',
  },
  duplicate_code: {
    status: 409,
    en: 'The code is already used',
    ar: 'الرمز مُستخدم بالفعل',
  },
  duplicate_item: {
    status: 409,
    en: 'The item is already on this document',
    ar: 'الصنف موجود بالفعل في هذا المستند',
  },
  duplicate_record: {
    status: 409,
    en: 'The record already exists',
    ar: 'السجل موجود بالفعل',
  },
  duplicate_period: {
    status: 409,
    en: 'The payroll period overlaps an existing one',
    ar: 'فترة الرواتب تتداخل مع فترة موجودة',
  },
  duplicate_default: {
    status: 409,
    en: 'A default already exists for this currency',
    ar: 'يوجد حساب افتراضي بالفعل لهذه العملة',
  },
  duplicate_email: {
    status: 409,
    en: 'Email already registered',
    ar: 'البريد الإلكتروني مسجّل بالفعل',
  },
  duplicate_phone: {
    status: 409,
    en: 'Phone already registered',
    ar: 'رقم الهاتف مسجّل بالفعل',
  },
  duplicate_user: {
    status: 409,
    en: 'A user for this contact already exists',
    ar: 'مستخدم لهذه القناة موجود بالفعل',
  },
  not_staff: {
    status: 409,
    en: 'The user is not a staff account',
    ar: 'المستخدم ليس حساب موظف',
  },
  pending_activation: {
    status: 409,
    en: 'The account is still pending activation',
    ar: 'الحساب ما زال بانتظار التفعيل',
  },
  version_conflict: {
    status: 409,
    en: 'The document changed since it was read',
    ar: 'تغيّر المستند منذ قراءته',
  },
  sku_immutable: {
    status: 409,
    en: 'The SKU cannot be changed after creation',
    ar: 'لا يمكن تغيير رمز الصنف بعد إنشائه',
  },
  unit_immutable: {
    status: 409,
    en: 'The unit cannot be changed after creation',
    ar: 'لا يمكن تغيير الوحدة بعد إنشائها',
  },
  not_draft: {
    status: 409,
    en: 'The document is not a draft',
    ar: 'المستند ليس مسودة',
  },
  not_confirmed: {
    status: 409,
    en: 'The document is not confirmed',
    ar: 'المستند غير مؤكد',
  },
  not_failed: {
    status: 409,
    en: 'The document is not in a failed state',
    ar: 'المستند ليس في حالة فشل',
  },
  already_voided: {
    status: 409,
    en: 'The document is already voided',
    ar: 'المستند ملغى بالفعل',
  },
  already_opened: {
    status: 409,
    en: 'The account is already opened',
    ar: 'الحساب مفتوح بالفعل',
  },
  already_paid: {
    status: 409,
    en: 'The document is already paid',
    ar: 'المستند مدفوع بالفعل',
  },
  already_applied: {
    status: 409,
    en: 'The adjustment is already applied',
    ar: 'التسوية مطبّقة بالفعل',
  },
  already_cancelled: {
    status: 409,
    en: 'The document is already cancelled',
    ar: 'المستند ملغى بالفعل',
  },
  partially_recovered: {
    status: 409,
    en: 'Part of this advance was already recovered by payroll',
    ar: 'تم استرداد جزء من هذه السلفة عبر الرواتب',
  },
  payments_allocated: {
    status: 409,
    en: 'Payments are allocated to this document',
    ar: 'مبالغ مُخصّصة لهذا المستند',
  },
  entries_exist: {
    status: 409,
    en: 'Ledger entries exist for this document',
    ar: 'توجد قيود دفتر لهذا المستند',
  },
  key_conflict: {
    status: 409,
    en: 'Idempotency key reused with a different body',
    ar: 'إعادة استخدام مفتاح التكرار مع جسم مختلف',
  },
  request_in_progress: {
    status: 409,
    en: 'An identical request is still in progress',
    ar: 'طلب مطابق قيد التنفيذ',
  },
  credit_limit_exceeded: {
    status: 409,
    en: 'Credit limit exceeded',
    ar: 'تجاوز حد الائتمان',
  },
  state_conflict: {
    status: 409,
    en: 'The document is not in a state that allows this action',
    ar: 'المستند ليس في حالة تسمح بهذا الإجراء',
  },
  returns_exist: {
    status: 409,
    en: 'Returns exist for this document',
    ar: 'إرجاعات موجودة لهذا المستند',
  },
  not_calculated: {
    status: 409,
    en: 'The payroll period has not been calculated',
    ar: 'لم تُحسب فترة الرواتب بعد',
  },
  not_approved: {
    status: 409,
    en: 'The payroll period is not approved',
    ar: 'فترة الرواتب غير معتمدة',
  },
  // --- Orders (M7.9): the state matrix's own refusals ---------------------
  customer_inactive: {
    status: 409,
    en: 'The customer account is not active',
    ar: 'حساب العميل غير نشط',
  },
  balance_not_zero: {
    status: 409,
    en: 'The account cannot be deleted while a balance is not zero',
    ar: 'لا يمكن حذف الحساب مع وجود رصيد غير صفري',
  },
  open_orders: {
    status: 409,
    en: 'The account cannot be deleted while orders are open',
    ar: 'لا يمكن حذف الحساب مع وجود طلبات مفتوحة',
  },
  not_confirmable: {
    status: 409,
    en: 'The order is not in a state that can be confirmed',
    ar: 'الطلب ليس في حالة تسمح بالتأكيد',
  },
  not_cancellable: {
    status: 409,
    en: 'The order is not in a state that can be cancelled',
    ar: 'الطلب ليس في حالة تسمح بالإلغاء',
  },
  not_rejectable: {
    status: 409,
    en: 'The order is not in a state that can be rejected',
    ar: 'الطلب ليس في حالة تسمح بالرفض',
  },
  empty_order: {
    status: 409,
    en: 'The order has no lines',
    ar: 'الطلب بلا أسطر',
  },

  // --- Business refusals (422): well-formed, not acceptable ---------------
  unknown_unit: {
    status: 422,
    en: 'Unknown unit',
    ar: 'وحدة غير معروفة',
  },
  unknown_category: {
    status: 422,
    en: 'Unknown category',
    ar: 'فئة غير معروفة',
  },
  unknown_item: {
    status: 422,
    en: 'Unknown item',
    ar: 'صنف غير معروف',
  },
  archived_item: {
    status: 422,
    en: 'The item is archived',
    ar: 'الصنف مؤرشف',
  },
  unsupported_currency: {
    status: 422,
    en: 'The currency is not supported by this deployment',
    ar: 'العملة غير مدعومة في هذا النشر',
  },
  no_price: {
    status: 422,
    en: 'No price applies to this item for this customer',
    ar: 'لا يوجد سعر ينطبق على هذا الصنف لهذا العميل',
  },
  unknown_worker: {
    status: 422,
    en: 'Unknown worker',
    ar: 'عامل غير معروف',
  },
  invalid_currency: {
    status: 422,
    en: 'Invalid currency',
    ar: 'عملة غير صالحة',
  },
  invalid_line: {
    status: 422,
    en: 'A document line is invalid',
    ar: 'سطر مستند غير صالح',
  },
  invalid_amount: {
    status: 422,
    en: 'Invalid amount',
    ar: 'مبلغ غير صالح',
  },
  invalid_fx_rate: {
    status: 422,
    en: 'Invalid exchange rate',
    ar: 'سعر صرف غير صالح',
  },
  invalid_allocation: {
    status: 422,
    en: 'Invalid payment allocation',
    ar: 'تخصيص دفعة غير صالح',
  },
  allocation_exceeds_outstanding: {
    status: 422,
    en: 'The allocation exceeds the outstanding amount',
    ar: 'التخصيص يتجاوز المبلغ المتبقي',
  },
  allocation_exceeds_payment: {
    status: 422,
    en: 'The allocation exceeds the payment amount',
    ar: 'التخصيص يتجاوز مبلغ الدفعة',
  },
  invalid_movement: {
    status: 422,
    en: 'Invalid stock movement',
    ar: 'حركة مخزون غير صالحة',
  },
  invalid_body: {
    status: 422,
    en: 'Request body was invalid for business rules',
    ar: 'جسم الطلب غير صالح لقاعدة تجارية',
  },
  invalid_query: {
    status: 422,
    en: 'A query parameter value is invalid',
    ar: 'قيمة معامل استعلام غير صالحة',
  },
  invalid_range: {
    status: 422,
    en: 'Invalid date range',
    ar: 'نطاق تاريخ غير صالح',
  },
  invalid_period: {
    status: 422,
    en: 'Invalid period',
    ar: 'فترة غير صالحة',
  },
  insufficient_stock: {
    status: 422,
    en: 'Insufficient stock',
    ar: 'المخزون غير كافٍ',
  },
  nothing_to_restock: {
    status: 422,
    en: 'Nothing left to restock',
    ar: 'لا يوجد ما يُعاد إلى المخزون',
  },
  exceeds_sold_quantity: {
    status: 422,
    en: 'The return exceeds the sold quantity',
    ar: 'الإرجاع يتجاوز الكمية المباعة',
  },
  missing_cost: {
    status: 422,
    en: 'The item has no cost attached',
    ar: 'للمنتج لا تكلفة مرفقة',
  },
  missing_rate: {
    status: 422,
    en: 'A rate is required for this worker',
    ar: 'معدل الأجر مطلوب لهذا العامل',
  },
  missing_fx_rate: {
    status: 422,
    en: 'An exchange rate is required',
    ar: 'سعر الصرف مطلوب',
  },
  no_price_list: {
    status: 422,
    en: 'No price list is assigned to the customer',
    ar: 'لا توجد قائمة أسعار مخصّصة للعميل',
  },
  base_currency: {
    status: 422,
    en: 'The base currency has no exchange rate',
    ar: 'العملة الأساسية ليس لها سعر صرف',
  },

  // --- Infrastructure ----------------------------------------------------
  internal_error: {
    status: 500,
    en: 'An internal error occurred',
    ar: 'حدث خطأ داخلي',
  },
  service_unavailable: {
    status: 503,
    en: 'A dependent service did not answer',
    ar: 'خدمة معتمدة لم ترد',
  },
} as const satisfies Record<string, ErrorCatalogEntry>;

export type ErrorCode = keyof typeof ERROR_CATALOG;

const CATALOG: Readonly<Record<string, ErrorCatalogEntry>> = ERROR_CATALOG;

/** The catalog entry for `code`, or undefined for a code not yet catalogued. */
export function errorEntry(code: string): ErrorCatalogEntry | undefined {
  return Object.hasOwn(CATALOG, code) ? CATALOG[code] : undefined;
}

/**
 * The English message for `code`; a code outside the catalog falls back to
 * its readable form (`insufficient_stock` → `insufficient stock`) so support
 * still sees something actionable.
 */
export function errorMessage(code: string): string {
  return errorEntry(code)?.en ?? code.replaceAll('_', ' ');
}

/** The reference Arabic translation, when the code is catalogued. */
export function errorMessageAr(code: string): string | undefined {
  return errorEntry(code)?.ar;
}