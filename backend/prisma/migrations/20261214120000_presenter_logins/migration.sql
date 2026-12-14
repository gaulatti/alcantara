-- CreateTable
CREATE TABLE "Presenter" (
    "id" SERIAL NOT NULL,
    "login" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "teamId" INTEGER,
    "passwordHash" TEXT NOT NULL,
    "active" BOOLEAN NOT NULL DEFAULT true,
    "anyTime" BOOLEAN NOT NULL DEFAULT false,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "Presenter_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "PresenterWindow" (
    "id" SERIAL NOT NULL,
    "presenterId" INTEGER NOT NULL,
    "programStateId" INTEGER NOT NULL,
    "dayOfWeek" INTEGER NOT NULL,
    "startMinute" INTEGER NOT NULL,
    "endMinute" INTEGER NOT NULL,

    CONSTRAINT "PresenterWindow_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "LiveSourceAuthAudit" (
    "id" TEXT NOT NULL,
    "outcome" TEXT NOT NULL,
    "presenterId" INTEGER,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "LiveSourceAuthAudit_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "Presenter_login_key" ON "Presenter"("login");

-- CreateIndex
CREATE INDEX "PresenterWindow_presenterId_idx" ON "PresenterWindow"("presenterId");

-- CreateIndex
CREATE INDEX "PresenterWindow_programStateId_idx" ON "PresenterWindow"("programStateId");

-- CreateIndex
CREATE INDEX "LiveSourceAuthAudit_createdAt_idx" ON "LiveSourceAuthAudit"("createdAt");

-- AddForeignKey
ALTER TABLE "PresenterWindow" ADD CONSTRAINT "PresenterWindow_presenterId_fkey" FOREIGN KEY ("presenterId") REFERENCES "Presenter"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "PresenterWindow" ADD CONSTRAINT "PresenterWindow_programStateId_fkey" FOREIGN KEY ("programStateId") REFERENCES "ProgramState"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "LiveSourceAuthAudit" ADD CONSTRAINT "LiveSourceAuthAudit_presenterId_fkey" FOREIGN KEY ("presenterId") REFERENCES "Presenter"("id") ON DELETE SET NULL ON UPDATE CASCADE;
