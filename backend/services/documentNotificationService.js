/**
 * Document Notification Service
 * Handles email notifications when documents (invoices, credit notes, statements) are uploaded
 * 
 * Features:
 * - Sends notifications to company's primary contact
 * - Sends notifications to all assigned users with notifications enabled
 * - Supports individual emails per document or summary emails per import batch
 * - Integrates with BullMQ email queue for rate limiting and reliability
 * - Uses Tabler email templates for professional, Outlook-compatible emails
 */

const { Company, User, UserCompany, Settings, sequelize } = require('../models');
const { queueEmail } = require('../utils/emailQueue');
const { renderTemplate, formatDate, formatCurrency } = require('../utils/tablerEmailRenderer');
const { Op } = require('sequelize');

/**
 * Get all users who should receive notifications for a company
 * @param {string} companyId - Company ID
 * @param {string} notificationType - 'invoice' or 'statement'
 * @returns {Promise<Array>} Array of user objects with notification preferences
 */
async function getNotificationRecipients(companyId, notificationType) {
  const recipients = [];
  const seenEmails = new Set();
  
  console.log(`[NotificationService] Getting ${notificationType} recipients for company ${companyId}`);
  
  // Check if test mode is active
  const settings = await Settings.getSettings();
  const testMode = settings?.emailProvider?.testMode;
  const isTestMode = testMode?.enabled && testMode?.redirectEmail;
  
  if (isTestMode) {
    console.log(`[NotificationService] 🧪 TEST MODE ACTIVE - Using test company's notification settings, emails will redirect to ${testMode.redirectEmail}`);
  }
  
  // Get company with primaryContact
  const company = await Company.findByPk(companyId, {
    include: [{
      model: User,
      as: 'primaryContact',
      required: false,
      attributes: ['id', 'name', 'email', 'role', 'isActive', 
        'sendInvoiceEmail', 'sendInvoiceAttachment', 
        'sendStatementEmail',
        'sendStatementPdfAttachment', 'sendStatementXlsAttachment',
        'sendEmailAsSummary']
    }]
  });
  
  if (!company) {
    console.warn(`[NotificationService] Company ${companyId} not found`);
    return [];
  }
  
  console.log(`[NotificationService]    Company: ${company.name}, sendInvoiceEmail=${company.sendInvoiceEmail}`);
  
  // Check company-level notification settings
  const companySettings = {
    sendInvoiceEmail: company.sendInvoiceEmail,
    sendInvoiceAttachment: company.sendInvoiceAttachment,
    sendStatementEmail: company.sendStatementEmail,
    sendStatementPdfAttachment: company.sendStatementPdfAttachment,
    sendStatementXlsAttachment: company.sendStatementXlsAttachment,
    sendEmailAsSummary: company.sendEmailAsSummary
  };
  
  // Add primary contact if applicable
  if (company.primaryContact && company.primaryContact.isActive) {
    const pc = company.primaryContact;
    const shouldNotify = notificationType === 'invoice' 
      ? (companySettings.sendInvoiceEmail || pc.sendInvoiceEmail)
      : (companySettings.sendStatementEmail || pc.sendStatementEmail);
    
    if (shouldNotify && !seenEmails.has(pc.email.toLowerCase())) {
      seenEmails.add(pc.email.toLowerCase());
      const recipient = {
        userId: pc.id,
        name: pc.name,
        email: pc.email,
        role: pc.role,
        isPrimaryContact: true,
        sendAsSummary: companySettings.sendEmailAsSummary || pc.sendEmailAsSummary
      };
      if (notificationType === 'statement') {
        // Statements have two independent toggles (PDF and XLS); company-level
        // toggles act as an OR over the user-level ones for backward compatibility
        // with existing setups where only the company has the flag set.
        recipient.sendPdfAttachment = !!(companySettings.sendStatementPdfAttachment || pc.sendStatementPdfAttachment);
        recipient.sendXlsAttachment = !!(companySettings.sendStatementXlsAttachment || pc.sendStatementXlsAttachment);
        // Legacy single flag preserved for any downstream code that still reads it.
        recipient.sendAttachment = recipient.sendPdfAttachment || recipient.sendXlsAttachment;
      } else {
        recipient.sendAttachment = !!(companySettings.sendInvoiceAttachment || pc.sendInvoiceAttachment);
      }
      recipients.push(recipient);
    }
  }
  
  // Get all ancestor company IDs (parents up the hierarchy)
  // Users assigned to a parent company should also receive notifications for child company documents
  const ancestorIds = [companyId];
  if (company.parentId) {
    // Walk up the hierarchy to find all ancestors
    let currentParentId = company.parentId;
    const maxDepth = 10; // Prevent infinite loops
    let depth = 0;
    while (currentParentId && depth < maxDepth) {
      ancestorIds.push(currentParentId);
      const parentCompany = await Company.findByPk(currentParentId, { attributes: ['id', 'parentId'] });
      currentParentId = parentCompany?.parentId;
      depth++;
    }
  }
  
  console.log(`[NotificationService]    Checking users assigned to company ${companyId} and ${ancestorIds.length - 1} ancestor(s)`);
  console.log(`[NotificationService]    Ancestor IDs to check: [${ancestorIds.join(', ')}]`);
  
  // DEBUG: First check what users are assigned to any of these companies
  const allAssignedUsers = await User.findAll({
    include: [{
      model: Company,
      as: 'companies',
      where: { id: { [Op.in]: ancestorIds } },
      through: { attributes: [] }
    }],
    where: { isActive: true }
  });
  
  console.log(`[NotificationService]    DEBUG: Total active users assigned to company/ancestors: ${allAssignedUsers.length}`);
  for (const u of allAssignedUsers) {
    console.log(`[NotificationService]      - ${u.email} role=${u.role} sendInvoiceEmail=${u.sendInvoiceEmail} sendStatementEmail=${u.sendStatementEmail}`);
  }
  
  // Get all users assigned to this company OR any of its parent companies
  const assignedUsers = await User.findAll({
    include: [{
      model: Company,
      as: 'companies',
      where: { id: { [Op.in]: ancestorIds } },
      through: { attributes: [] }
    }],
    where: {
      isActive: true,
      ...(notificationType === 'invoice' ? { sendInvoiceEmail: true } : { sendStatementEmail: true })
    }
  });
  
  console.log(`[NotificationService]    Found ${assignedUsers.length} assigned users with ${notificationType} notifications enabled`);
  
  for (const user of assignedUsers) {
    console.log(`[NotificationService]      - Assigned user: ${user.email} (sendInvoiceEmail=${user.sendInvoiceEmail})`);
    
    if (!seenEmails.has(user.email.toLowerCase())) {
      seenEmails.add(user.email.toLowerCase());
      const recipient = {
        userId: user.id,
        name: user.name,
        email: user.email,
        role: user.role,
        isPrimaryContact: false,
        sendAsSummary: user.sendEmailAsSummary
      };
      if (notificationType === 'statement') {
        recipient.sendPdfAttachment = !!user.sendStatementPdfAttachment;
        recipient.sendXlsAttachment = !!user.sendStatementXlsAttachment;
        recipient.sendAttachment = recipient.sendPdfAttachment || recipient.sendXlsAttachment;
      } else {
        recipient.sendAttachment = !!user.sendInvoiceAttachment;
      }
      recipients.push(recipient);
    }
  }
  
  // NOTE: Users with allCompanies=true are NOT included here
  // They receive the admin summary email instead (sent by batchNotificationService)
  // This prevents duplicate notifications to global admins
  
  // TEST MODE FALLBACK: If test mode is enabled but no recipients found,
  // add a test recipient so we can still test the email flow
  if (recipients.length === 0 && isTestMode) {
    console.log(`[NotificationService] 🧪 TEST MODE: No recipients configured for test company, adding fallback test recipient`);
    
    // Use company-level settings if available, otherwise defaults
    const company = await Company.findByPk(companyId, {
      attributes: ['id', 'name', 'sendInvoiceEmail', 'sendInvoiceAttachment',
        'sendStatementEmail', 'sendStatementPdfAttachment', 'sendStatementXlsAttachment',
        'sendEmailAsSummary']
    });

    const fallback = {
      userId: 'test-fallback',
      name: `Test Recipient (${company?.name || 'Unknown'})`,
      email: testMode.redirectEmail,
      role: 'test_recipient',
      isPrimaryContact: false,
      sendAsSummary: company?.sendEmailAsSummary === true
    };
    if (notificationType === 'statement') {
      fallback.sendPdfAttachment = company?.sendStatementPdfAttachment !== false;
      fallback.sendXlsAttachment = company?.sendStatementXlsAttachment !== false;
      fallback.sendAttachment = fallback.sendPdfAttachment || fallback.sendXlsAttachment;
    } else {
      fallback.sendAttachment = company?.sendInvoiceAttachment !== false;
    }
    recipients.push(fallback);
  }
  
  return recipients;
}

/**
 * Queue notifications for uploaded documents
 * @param {Object} options - Notification options
 * @param {string} options.companyId - Company ID
 * @param {string} options.companyName - Company name
 * @param {string} options.importId - Import batch ID
 * @param {Array} options.invoices - Array of invoice objects
 * @param {Array} options.creditNotes - Array of credit note objects  
 * @param {Array} options.statements - Array of statement objects
 * @param {string} options.triggeredByUserId - User who triggered the import
 * @param {string} options.triggeredByEmail - Email of user who triggered import
 */
async function queueDocumentNotifications(options) {
  const {
    companyId,
    companyName,
    importId,
    invoices = [],
    creditNotes = [],
    statements = [],
    triggeredByUserId,
    triggeredByEmail
  } = options;
  
  console.log(`[NotificationService] Processing notifications for company ${companyName} (${companyId})`);
  console.log(`[NotificationService]    Invoices: ${invoices.length}, Credit Notes: ${creditNotes.length}, Statements: ${statements.length}`);
  
  const settings = await Settings.getSettings();
  const portalName = settings?.siteTitle || 'Invoice Portal';
  const { getFrontendUrl } = require('../utils/urlConfig');
  const portalUrl = getFrontendUrl();
  
  const company = await Company.findByPk(companyId, {
    include: [{
      model: User,
      as: 'primaryContact',
      required: false,
      attributes: ['id', 'name', 'email', 'role', 'isActive',
        'sendInvoiceEmail', 'sendInvoiceAttachment',
        'sendStatementEmail',
        'sendStatementPdfAttachment', 'sendStatementXlsAttachment',
        'sendEmailAsSummary']
    }]
  });
  
  if (!company) {
    console.warn(`[NotificationService] Company ${companyId} not found`);
    return { recipientCount: 0, emailsQueued: 0, emails: [] };
  }
  
  // Get recipients for invoices/credit notes
  const invoiceRecipients = invoices.length > 0 || creditNotes.length > 0
    ? await getNotificationRecipients(companyId, 'invoice')
    : [];
  
  // Get recipients for statements
  const statementRecipients = statements.length > 0
    ? await getNotificationRecipients(companyId, 'statement')
    : [];
  
  // Combine and dedupe recipients
  const allRecipients = new Map();
  
  for (const r of [...invoiceRecipients, ...statementRecipients]) {
    if (!allRecipients.has(r.email)) {
      allRecipients.set(r.email, {
        ...r,
        receiveInvoiceNotification: invoiceRecipients.some(ir => ir.email === r.email),
        receiveStatementNotification: statementRecipients.some(sr => sr.email === r.email)
      });
    } else {
      const existing = allRecipients.get(r.email);
      existing.receiveInvoiceNotification = existing.receiveInvoiceNotification || 
        invoiceRecipients.some(ir => ir.email === r.email);
      existing.receiveStatementNotification = existing.receiveStatementNotification || 
        statementRecipients.some(sr => sr.email === r.email);
    }
  }
  
  console.log(`[NotificationService] Found ${allRecipients.size} recipients for ${companyName}`);
  if (allRecipients.size > 0) {
    for (const [email, recipient] of allRecipients) {
      console.log(`[NotificationService]    - ${email} (${recipient.role}) sendAsSummary=${recipient.sendAsSummary}, sendAttachment=${recipient.sendAttachment}`);
    }
  } else {
    console.log(`[NotificationService]    No users found with notifications enabled for this company`);
    console.log(`[NotificationService]    Check: Users must have sendInvoiceEmail=true AND be assigned to this company`);
  }
  
  const queuedEmails = [];
  
  // Group recipients by email content for batching (Office 365 optimization)
  // Group summary recipients together
  const summaryRecipients = [];
  const individualEmailGroups = new Map(); // Key: documentId, Value: array of recipients
  
  for (const [email, recipient] of allRecipients) {
    if (recipient.sendAsSummary) {
      summaryRecipients.push(recipient);
    } else {
      // Group individual emails by document
      if (recipient.receiveInvoiceNotification) {
        for (const invoice of invoices) {
          const key = `invoice_${invoice.id}`;
          if (!individualEmailGroups.has(key)) {
            individualEmailGroups.set(key, { document: invoice, documentType: 'invoice', recipients: [] });
          }
          individualEmailGroups.get(key).recipients.push(recipient);
        }
        for (const creditNote of creditNotes) {
          const key = `creditnote_${creditNote.id}`;
          if (!individualEmailGroups.has(key)) {
            individualEmailGroups.set(key, { document: creditNote, documentType: 'credit_note', recipients: [] });
          }
          individualEmailGroups.get(key).recipients.push(recipient);
        }
      }
      if (recipient.receiveStatementNotification) {
        for (const statement of statements) {
          const key = `statement_${statement.id}`;
          if (!individualEmailGroups.has(key)) {
            individualEmailGroups.set(key, { document: statement, documentType: 'statement', recipients: [] });
          }
          individualEmailGroups.get(key).recipients.push(recipient);
        }
      }
    }
  }
  
  // Queue one summary email per attachment preference, so a recipient who
  // asked for attachments gets them even in summary mode.
  const summaryGroups = new Map();
  for (const r of summaryRecipients) {
    const key = `${!!r.sendAttachment}|${!!r.sendPdfAttachment}|${!!r.sendXlsAttachment}`;
    if (!summaryGroups.has(key)) summaryGroups.set(key, []);
    summaryGroups.get(key).push(r);
  }
  for (const group of summaryGroups.values()) {
    try {
      const summaryEmail = await queueBatchSummaryEmail({
        recipients: group,
        companyName,
        companyId,
        importId,
        invoices,
        creditNotes,
        statements,
        portalName,
        portalUrl,
        triggeredByUserId,
        triggeredByEmail
      });
      queuedEmails.push(summaryEmail);
    } catch (error) {
      console.error(`[NotificationService] Error queuing batch summary email:`, error.message);
    }
  }
  
  // Queue individual emails (batch when possible for Office 365).
  // Statements always bypass batching because attachment plan is per-recipient (PDF/XLS).
  // Invoices/credit-notes also need per-recipient handling when any recipient wants
  // attachments, otherwise a single batch email cannot respect mixed preferences.
  for (const [key, group] of individualEmailGroups) {
    try {
      const isStatement = group.documentType === 'statement';
      const hasAnyInvoiceAttachments = group.recipients.some(r => !!r.sendAttachment);
      const canBatchWithoutAttachmentMismatch =
        group.recipients.length > 1 &&
        !isStatement &&
        !hasAnyInvoiceAttachments;

      if (canBatchWithoutAttachmentMismatch) {
        const batchEmail = await queueBatchIndividualEmail({
          recipients: group.recipients,
          document: group.document,
          documentType: group.documentType,
          companyName,
          companyId,
          portalName,
          portalUrl,
          triggeredByUserId,
          triggeredByEmail
        });
        queuedEmails.push(batchEmail);
      } else {
        for (const recipient of group.recipients) {
          const emailResult = await queueIndividualEmail({
            recipient,
            document: group.document,
            documentType: group.documentType,
            companyName,
            companyId,
            portalName,
            portalUrl,
            triggeredByUserId,
            triggeredByEmail
          });
          queuedEmails.push(emailResult);
        }
      }
    } catch (error) {
      console.error(`[NotificationService] Error queuing email for ${key}:`, error.message);
    }
  }
  
  
  console.log(`[NotificationService] Queued ${queuedEmails.length} notification emails`);
  
  return {
    recipientCount: allRecipients.size,
    emailsQueued: queuedEmails.length,
    emails: queuedEmails
  };
}

/**
 * Files to attach for one document, per the recipient's preferences.
 * Statements attach PDF and/or XLS independently; invoices and credit notes
 * attach their single file when sendAttachment is on.
 */
function buildAttachments(recipient, document, documentType) {
  const fs = require('fs');
  const path = require('path');
  const attachments = [];

  if (documentType === 'statement') {
    if (recipient.sendPdfAttachment) {
      const pdfPath = document.pdfFileUrl ||
        (document.fileUrl && document.fileUrl.toLowerCase().endsWith('.pdf') ? document.fileUrl : null);
      if (pdfPath && fs.existsSync(pdfPath)) {
        attachments.push({ filename: path.basename(pdfPath), path: pdfPath });
      } else if (pdfPath) {
        console.warn(`[NotificationService] Recipient ${recipient.email} opted in for PDF but file is missing: ${pdfPath}`);
      }
    }
    if (recipient.sendXlsAttachment) {
      const xlsPath = document.xlsFileUrl ||
        (document.fileUrl && (document.fileUrl.toLowerCase().endsWith('.xls') || document.fileUrl.toLowerCase().endsWith('.xlsx'))
          ? document.fileUrl
          : null);
      if (xlsPath && fs.existsSync(xlsPath)) {
        attachments.push({ filename: path.basename(xlsPath), path: xlsPath });
      } else if (xlsPath) {
        console.warn(`[NotificationService] Recipient ${recipient.email} opted in for XLS but file is missing: ${xlsPath}`);
      }
    }
    console.log(`[NotificationService] Statement attachment plan for ${recipient.email}: pdf=${recipient.sendPdfAttachment ? 'yes' : 'no'}, xls=${recipient.sendXlsAttachment ? 'yes' : 'no'}, attached=${attachments.length}`);
  } else if (recipient.sendAttachment && document.fileUrl) {
    if (fs.existsSync(document.fileUrl)) {
      attachments.push({
        filename: document.originalName || path.basename(document.fileUrl),
        path: document.fileUrl
      });
    } else {
      console.warn(`[NotificationService] Recipient ${recipient.email} opted in for attachment but file is missing: ${document.fileUrl}`);
    }
  }

  return attachments;
}

/**
 * Queue a batch summary email for multiple recipients (Office 365 optimization)
 * @param {Object} options - Batch summary email options
 * @returns {Promise<Object>} Queue result
 */
async function queueBatchSummaryEmail(options) {
  const {
    recipients,
    companyName,
    companyId,
    importId,
    invoices,
    creditNotes,
    statements,
    portalName,
    portalUrl,
    triggeredByUserId,
    triggeredByEmail
  } = options;
  
  if (!recipients || recipients.length === 0) {
    return null;
  }
  
  const totalDocuments = invoices.length + creditNotes.length + statements.length;
  
  if (totalDocuments === 0) {
    return null;
  }
  
  // Get settings for template
  const settings = await Settings.getSettings();
  const retentionDays = settings?.documentRetentionPeriod || 30;
  
  // Render template (use first recipient's name for template, but send to all)
  const html = renderTemplate('document-summary', {
    userName: 'Valued Customer', // Generic greeting for batch
    totalDocuments: totalDocuments.toString(),
    invoiceCount: invoices.length > 0 ? invoices.length.toString() : '',
    creditNoteCount: creditNotes.length > 0 ? creditNotes.length.toString() : '',
    statementCount: statements.length > 0 ? statements.length.toString() : '',
    retentionPeriod: retentionDays.toString()
  }, settings);
  
  const subject = `Document Summary - ${totalDocuments} new document${totalDocuments > 1 ? 's' : ''} available`;

  // Get recipient emails
  const recipientEmails = recipients.map(r => r.email);

  // Every recipient in this batch shares one attachment preference (grouped by the caller)
  const attachments = [
    ...invoices.flatMap(d => buildAttachments(recipients[0], d, 'invoice')),
    ...creditNotes.flatMap(d => buildAttachments(recipients[0], d, 'credit_note')),
    ...statements.flatMap(d => buildAttachments(recipients[0], d, 'statement'))
  ];

  const result = await queueEmail({
    to: recipientEmails, // Array for batch
    subject,
    html,
    attachments: attachments.length > 0 ? attachments : undefined,
    templateName: 'document_upload_summary',
    metadata: {
      userId: triggeredByUserId || null,
      userEmail: triggeredByEmail || 'system',
      companyId,
      companyName,
      importId,
      notificationType: 'summary_batch',
      documentCounts: {
        invoices: invoices.length,
        creditNotes: creditNotes.length,
        statements: statements.length
      },
      // Explicit per-type IDs so the email job can back-fill
      // lastNotificationMessageId/lastNotifiedAt on every document included
      // in the summary once the SMTP send succeeds. Without these, summary
      // emails would leave the source documents with no persisted evidence
      // of send.
      invoiceIds: invoices.map(d => d.id).filter(Boolean),
      creditNoteIds: creditNotes.map(d => d.id).filter(Boolean),
      statementIds: statements.map(d => d.id).filter(Boolean),
      documentNumbers: [...invoices, ...creditNotes, ...statements]
        .map(d => d.invoiceNumber || d.creditNoteNumber || d.statementNumber).filter(Boolean),
      recipientCount: recipients.length,
      attachmentCount: attachments.length
    }
  });
  
  console.log(`[NotificationService] Queued batch summary email to ${recipients.length} recipients`);
  
  return { type: 'summary_batch', recipientCount: recipients.length, jobId: result.job?.id };
}

/**
 * Queue a batch individual email for multiple recipients (Office 365 optimization)
 * @param {Object} options - Batch individual email options
 * @returns {Promise<Object>} Queue result
 */
async function queueBatchIndividualEmail(options) {
  const {
    recipients,
    document,
    documentType,
    companyName,
    companyId,
    portalName,
    portalUrl,
    triggeredByUserId,
    triggeredByEmail
  } = options;
  
  if (!recipients || recipients.length === 0 || !document) {
    return null;
  }
  
  // Get settings for template
  const settings = await Settings.getSettings();
  const retentionDays = settings?.documentRetentionPeriod || 30;
  
  // Determine document type name
  const documentTypeName = documentType === 'credit_note' ? 'Credit Note' : 
                          documentType === 'statement' ? 'Statement' : 'Invoice';
  
  // Build document URL
  const documentUrl = documentType === 'credit_note' 
    ? `${portalUrl}/credit-notes/${document.id}/view`
    : documentType === 'statement'
    ? `${portalUrl}/statements/${document.id}/view`
    : `${portalUrl}/invoices/${document.id}/view`;
  
  // Render template (generic greeting for batch)
  const html = renderTemplate('document-notification', {
    userName: 'Valued Customer', // Generic for batch
    documentTypeName,
    documentNumber: document.invoiceNumber || document.creditNoteNumber || document.statementNumber || 'N/A',
    documentDate: formatDate(document.issueDate || document.createdAt),
    documentAmount: formatCurrency(document.amount || 0),
    supplierName: companyName,
    documentUrl,
    retentionPeriod: retentionDays.toString()
  }, settings);
  
  const subject = `New ${documentTypeName} - ${document.invoiceNumber || document.creditNoteNumber || document.statementNumber || 'Document'}`;
  
  // Get recipient emails
  const recipientEmails = recipients.map(r => r.email);
  
  const result = await queueEmail({
    to: recipientEmails, // Array for batch
    subject,
    html,
    templateName: `document_${documentType}_notification`,
    metadata: {
      userId: triggeredByUserId || null,
      userEmail: triggeredByEmail || 'system',
      companyId,
      companyName,
      documentId: document.id,
      documentType,
      notificationType: 'individual_batch',
      recipientCount: recipients.length
    }
  });
  
  console.log(`[NotificationService] Queued batch individual email for ${documentTypeName} to ${recipients.length} recipients`);
  
  return { type: 'individual_batch', documentType, recipientCount: recipients.length, jobId: result.job?.id };
}

/**
 * Queue a summary email for a recipient (using Tabler template)
 */
async function queueSummaryEmail(options) {
  const {
    recipient,
    companyName,
    companyId,
    importId,
    invoices,
    creditNotes,
    statements,
    portalName,
    portalUrl,
    triggeredByUserId,
    triggeredByEmail
  } = options;
  
  const totalDocuments = invoices.length + creditNotes.length + statements.length;
  
  if (totalDocuments === 0) {
    return null;
  }
  
  // Get settings for template
  const settings = await Settings.getSettings();
  const retentionDays = settings?.documentRetentionPeriod || 30;
  
  // Render using Tabler template
  const html = renderTemplate('document-summary', {
    userName: recipient.name,
    totalDocuments: totalDocuments.toString(),
    invoiceCount: invoices.length > 0 ? invoices.length.toString() : '',
    creditNoteCount: creditNotes.length > 0 ? creditNotes.length.toString() : '',
    statementCount: statements.length > 0 ? statements.length.toString() : '',
    retentionPeriod: retentionDays.toString()
  }, settings);
  
  const subject = `Document Summary - ${totalDocuments} new document${totalDocuments > 1 ? 's' : ''} available`;
  
  const result = await queueEmail({
    to: recipient.email,
    subject,
    html,
    templateName: 'document_upload_summary',
    metadata: {
      userId: triggeredByUserId || null,
      userEmail: triggeredByEmail || 'system',
      companyId,
      companyName,
      importId,
      notificationType: 'summary',
      documentCounts: {
        invoices: invoices.length,
        creditNotes: creditNotes.length,
        statements: statements.length
      },
      // See queueBatchSummaryEmail — pass IDs through so the email job can
      // back-fill lastNotificationMessageId/lastNotifiedAt on the underlying
      // documents once the SMTP send succeeds.
      invoiceIds: invoices.map(d => d.id).filter(Boolean),
      creditNoteIds: creditNotes.map(d => d.id).filter(Boolean),
      statementIds: statements.map(d => d.id).filter(Boolean)
    }
  });
  
  return { type: 'summary', recipient: recipient.email, jobId: result.job?.id };
}

/**
 * Queue an individual document notification email (using Tabler template)
 */
async function queueIndividualEmail(options) {
  const {
    recipient,
    document,
    documentType,
    companyName,
    companyId,
    portalName,
    portalUrl,
    triggeredByUserId,
    triggeredByEmail
  } = options;
  
  // Get settings for template
  const settings = await Settings.getSettings();
  
  const documentTypeName = documentType === 'credit_note' ? 'Credit Note' 
    : documentType === 'statement' ? 'Statement' 
    : 'Invoice';
  
  // Build direct document URL (e.g., /invoices/123/view or /credit-notes/456/view)
  const documentPath = documentType === 'credit_note' ? 'credit-notes' 
    : documentType === 'statement' ? 'statements' 
    : 'invoices';
  const documentUrl = `${portalUrl}/${documentPath}/${document.id}/view`;
  
  const documentNumber = document.invoiceNumber || document.creditNoteNumber || 
    document.statementNumber || document.id;
  
  // Format amount with currency if present
  const formattedAmount = document.amount 
    ? formatCurrency(document.amount)
    : '';
  
  // Format date if present
  const formattedDate = document.date 
    ? formatDate(document.date)
    : '';
  
  // Get retention period for disclaimer
  const retentionDays = settings?.documentRetentionPeriod || 30;
  
  const attachments = buildAttachments(recipient, document, documentType);

  // Render using Tabler template
  const html = renderTemplate('document-notification', {
    userName: recipient.name,
    documentTypeName,
    documentNumber: documentNumber.toString(),
    documentDate: formattedDate,
    documentAmount: formattedAmount,
    documentUrl,
    supplierName: companyName,
    hasAttachment: attachments.length > 0 ? 'true' : '',
    retentionPeriod: retentionDays.toString()
  }, settings);
  
  const subject = `New ${documentTypeName} Available - ${companyName}`;
  
  const result = await queueEmail({
    to: recipient.email,
    subject,
    html,
    attachments: attachments.length > 0 ? attachments : undefined,
    templateName: 'document_upload_notification',
    metadata: {
      userId: triggeredByUserId || null,
      userEmail: triggeredByEmail || 'system',
      companyId,
      companyName,
      notificationType: 'individual',
      documentType,
      documentId: document.id,
      documentNumber,
      attachmentCount: attachments.length
    }
  });
  
  return { type: documentType, recipient: recipient.email, jobId: result.job?.id };
}


module.exports = {
  getNotificationRecipients,
  queueDocumentNotifications,
  queueSummaryEmail,
  queueBatchSummaryEmail,
  queueIndividualEmail,
  queueBatchIndividualEmail
};
