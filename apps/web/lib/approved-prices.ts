// Owner-approved NGN catalogue, 19 October 2026; Regular 2 TB dropped and Archive added 20 December 2026. Amounts below are whole naira.
// Display only: checkout must match an active server-side price and Paystack plan.
export const approvedStoragePrices = [
 {code:'FREE_5',displayName:'5 GB Free',quotaBytes:'5000000000',monthly:0,annual:0,storageTier:'REGULAR'},
 {code:'STANDARD_32',displayName:'32 GB',quotaBytes:'32000000000',monthly:599,annual:5990,storageTier:'REGULAR'},
 {code:'STANDARD_64',displayName:'64 GB',quotaBytes:'64000000000',monthly:999,annual:9990,storageTier:'REGULAR'},
 {code:'STANDARD_128',displayName:'128 GB',quotaBytes:'128000000000',monthly:1999,annual:19990,storageTier:'REGULAR'},
 {code:'STANDARD_256',displayName:'256 GB',quotaBytes:'256000000000',monthly:3499,annual:34990,storageTier:'REGULAR'},
 {code:'STANDARD_512',displayName:'512 GB',quotaBytes:'512000000000',monthly:6499,annual:64990,storageTier:'REGULAR'},
 {code:'STANDARD_1TB',displayName:'1 TB',quotaBytes:'1000000000000',monthly:10999,annual:109990,storageTier:'REGULAR'},
 // ACL-007 archive plans (owner-approved 20 December 2026). Cold storage: files come back within 48 hours.
 {code:'ARCHIVE_128',displayName:'Archive 128 GB',quotaBytes:'128000000000',monthly:699,annual:6990,storageTier:'ARCHIVE'},
 {code:'ARCHIVE_256',displayName:'Archive 256 GB',quotaBytes:'256000000000',monthly:1199,annual:11990,storageTier:'ARCHIVE'},
 {code:'ARCHIVE_512',displayName:'Archive 512 GB',quotaBytes:'512000000000',monthly:1999,annual:19990,storageTier:'ARCHIVE'},
 {code:'ARCHIVE_1TB',displayName:'Archive 1 TB',quotaBytes:'1000000000000',monthly:3499,annual:34990,storageTier:'ARCHIVE'},
 {code:'ARCHIVE_2TB',displayName:'Archive 2 TB',quotaBytes:'2000000000000',monthly:6999,annual:69990,storageTier:'ARCHIVE'},
 {code:'ARCHIVE_5TB',displayName:'Archive 5 TB',quotaBytes:'5000000000000',monthly:16999,annual:169990,storageTier:'ARCHIVE'},
] as const;
// Above the largest plan, people ask for a quote. Starting rates per TB a month, minimum 3 TB.
export const storageRequestRates={archivePerTb:3499,regularPerTb:17999,minimumTb:3} as const;
// Free restores a month on each archive plan, in GB (decimal).
export const archiveRestoreGb:Record<string,number>={ARCHIVE_128:2,ARCHIVE_256:2,ARCHIVE_512:2,ARCHIVE_1TB:3,ARCHIVE_2TB:5,ARCHIVE_5TB:10};
