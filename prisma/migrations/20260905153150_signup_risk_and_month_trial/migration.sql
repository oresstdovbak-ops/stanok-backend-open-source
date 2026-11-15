-- AlterTable
ALTER TABLE "Business" ADD COLUMN     "signupReviewIgnored" BOOLEAN NOT NULL DEFAULT false,
ADD COLUMN     "signupReviewIgnoredScore" INTEGER NOT NULL DEFAULT 0,
ADD COLUMN     "signupRiskCheckedAt" TIMESTAMP(3),
ADD COLUMN     "signupRiskFlags" JSONB,
ADD COLUMN     "signupRiskScore" INTEGER NOT NULL DEFAULT 0;
