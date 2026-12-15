const ALL_TYPESCRIPT_SPECS = /\.spec\.ts$/;

export function getFirebaseTestMatch({ includeAllSpecs = false } = {}) {
  return includeAllSpecs
    ? ALL_TYPESCRIPT_SPECS
    : /(^|\/)(firebase|public-catalog|member-invite|purchase-ux2|purchase-ticket-flow|purchase-name-preservation|functions|smoke|responsive|theme|pricing-strategy|admin-areas|stock-point-dialog|mobile-nav|card-keyboard|point-cuts-ux|statement-import|order-tier-recommendation|point-inventory-touch-target|packaging)\.spec\.ts$/;
}

export function getFoundationTestMatch({ includeAllSpecs = false } = {}) {
  return includeAllSpecs
    ? ALL_TYPESCRIPT_SPECS
    : /(^|\/)(firebase|public-catalog|member-invite|purchase-ux2|functions|smoke|stock-point-dialog|point-inventory-touch-target|statement-import)\.spec\.ts$/;
}
