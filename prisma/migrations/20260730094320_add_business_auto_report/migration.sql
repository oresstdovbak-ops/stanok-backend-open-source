-- AlterTable
ALTER TABLE "Business" ADD COLUMN     "autoReportMode" TEXT NOT NULL DEFAULT 'off',
ADD COLUMN     "autoReportPath" TEXT;
