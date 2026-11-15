-- AlterTable
ALTER TABLE "Business" ADD COLUMN     "leadsReportEnabled" BOOLEAN NOT NULL DEFAULT false,
ADD COLUMN     "leadsReportMode" TEXT NOT NULL DEFAULT 'off',
ADD COLUMN     "leadsReportPath" TEXT,
ADD COLUMN     "leadsReportPlatforms" TEXT[] DEFAULT ARRAY['instagram', 'telegram', 'prom', 'olx']::TEXT[];
