"use client";

import { useLocale } from "next-intl";
import { type ProductNameCase, productName } from "@/lib/brand";

/** Returns the product name for the active locale. */
export function useProductName(
    grammaticalCase: ProductNameCase = "nominative",
): string {
    return productName(useLocale(), grammaticalCase);
}
