"use client";
import React from "react";
import Layout from "../../components/Layout";
import ClientEmails from "../../components/ClientEmails";
import ErrorBoundary from "../../components/ErrorBoundary";
import EnvironmentValidator from "../../components/EnvironmentValidator";

// Force dynamic rendering for pages that use search parameters
export const dynamic = 'force-dynamic'

export default function ClientEmailsPage() {
  return (
    <EnvironmentValidator>
      <ErrorBoundary>
        <Layout>
          <ClientEmails />
        </Layout>
      </ErrorBoundary>
    </EnvironmentValidator>
  );
}
