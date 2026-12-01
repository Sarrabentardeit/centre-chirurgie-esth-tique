import { prisma } from '../../lib/prisma.js'
import { AppError } from '../../middleware/errorHandler.js'
import { logger } from '../../lib/logger.js'
import bcrypt from 'bcryptjs'
import { mkdir } from 'node:fs/promises'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import type {
  CreateUserByGestionnaireInput,
  LogistiqueInput,
  PlanningSejourInput,
  RefuseDevisInput,
  UpdatePatientFicheInput,
  UpdateUserByGestionnaireInput,
  UpdateTemplateInput,
  UpsertDevisDraftInput,
} from './gestionnaire.schema.js'
import { isTunisianPhone, TUNISIA_PHONE_BLOCK_MESSAGE } from '../../lib/phonePolicy.js'
import { formatAgendaSlot } from '../../lib/agendaTime.js'
import { getDashboardInterventions } from '../../lib/interventionsDashboard.js'
import type { CreateAgendaEventInput, UpdateAgendaEventInput } from '../medecin/medecin.schema.js'
import * as googleCalendar from '../google-calendar/google-calendar.service.js'
import {
  formatDevisPdfFileName,
  generateNextMcReference,
  resolvePatientReference,
  resolveSharedDevisNumber,
  syncPatientDossierFromDevis,
} from '../../lib/devisNumber.js'
import { notifyStaff } from '../../lib/staffNotifications.js'
import { createUserNotification } from '../../lib/userNotifications.js'
import { buildPlanningSejourHtml, moisLabelFromDate } from '../../lib/planningSejourHtml.js'
import { buildPatientStatusWhere, countDossierBuckets, creeParWhere } from '../../lib/dossierFilters.js'
import { sendDevisReadyEmail, sendDevisRappelEmail, sendNotificationEmail } from '../../lib/mailer.js'
import { renderHtmlToPdf } from '../../lib/htmlPdf.js'
import { planningPdfDiskPath, planningPdfFileName, publicPlanningPdfUrl } from '../../lib/planningPdfPublic.js'
import { buildDevisWhatsAppPayload, buildWhatsAppClickToChatUrl, toWhatsAppDigits, type DevisWhatsAppPayload } from '../../lib/whatsappDevis.js'
import { buildPlanningAccompagnementMessage } from '../../lib/whatsappPlanning.js'
import { publicDevisPdfUrl } from '../../lib/devisPdfPublic.js'
import type { UpdatePatientStatusInput } from '../medecin/medecin.schema.js'
import { softDeleteDevisPdfMessages, sendStaffOnlyMessage } from '../chat/chat.service.js'
import { supersedeOtherAcceptedDevis } from '../../lib/devisAccept.js'
import { persistUploadBytes } from '../../lib/uploadCrypto.js'
import { blindIndex, normalizeEmail } from '../../lib/fieldCrypto.js'

const UPLOADS_DIR = path.join(path.dirname(fileURLToPath(import.meta.url)), '../../../uploads')


/** Édition planning séjour : après acceptation du devis (parcours séjour). */
const PLANNING_SEJOUR_STATUSES = [
  'devis_accepte',
  'date_reservee',
  'logistique',
  'intervention',
  'post_op',
  'suivi_termine',
] as const

const patientListInclude = {
  user: { select: { id: true, fullName: true, email: true, createdAt: true } },
  formulaires: { orderBy: { createdAt: 'desc' as const }, take: 1 },
  /** Tous les devis actifs : le filtre KPI utilise le statut prioritaire (accepte > envoye > …). */
  devis: { where: { deletedAt: null }, orderBy: { dateCreation: 'desc' as const } },
  /** Dates séjour — tri acceptés / mois (arrivée + intervention). */
  logistique: { select: { dateIntervention: true, dateArrivee: true } },
  _count: { select: { rapports: true } },
} as const

/** Devis visibles (non soft-supprimés). */
const devisActiveWhere = { deletedAt: null } as const

type TemplateKey =
  | 'formulaireAck'
  | 'devisSent'
  | 'refus'
  | 'abstention'
  | 'devisRappel'
  | 'confirmationReservation'
type TemplateChannel = 'chat' | 'notification' | 'both'

type TemplateRecord = {
  key: TemplateKey
  title: string
  content: string
  channel: TemplateChannel
  active: boolean
  updatedAt: string
  updatedBy: string
}

export const TEMPLATE_KEYS: TemplateKey[] = [
  'formulaireAck',
  'devisSent',
  'refus',
  'abstention',
  'devisRappel',
  'confirmationReservation',
]

const DEFAULT_TEMPLATES: Record<TemplateKey, Omit<TemplateRecord, 'updatedAt' | 'updatedBy'>> = {
  formulaireAck: {
    key: 'formulaireAck',
    title: 'Accusé réception formulaire',
    content: 'Bonjour {prenom} {nom}, nous avons bien reçu votre formulaire. Notre équipe vous recontacte rapidement.',
    channel: 'notification',
    active: true,
  },
  devisSent: {
    key: 'devisSent',
    title: 'Devis envoyé',
    content: 'Bonjour {prenom} {nom}, votre devis est disponible sur votre espace patient.',
    channel: 'both',
    active: true,
  },
  refus: {
    key: 'refus',
    title: 'Dossier non retenu',
    content: 'Bonjour {prenom} {nom}, une mise à jour a été faite sur votre dossier. {reason}',
    channel: 'chat',
    active: true,
  },
  abstention: {
    key: 'abstention',
    title: 'Décision d’abstention',
    content: `Chère Madame,
Merci encore pour votre intérêt et la confiance que vous témoignez envers le cabinet du Dr CHENNOUFI.
Après un examen attentif de vos photos et de votre dossier médical, nous sommes au regret de vous informer que le Dr CHENNOUFI a pris la décision de ne pas intervenir dans votre cas.
Cette décision relève d’une démarche éthique et professionnelle, guidée par son exigence de sécurité, de résultats cohérents et d’adéquation avec sa pratique chirurgicale.
Nous vous remercions de votre compréhension et vous souhaitons le meilleur dans la poursuite de votre démarche.
Je vous souhaite une excellente journée.
Bien cordialement,
Houda Chennoufi
Conciergerie & coordination patients
Cabinet du Dr Mehdi Chennoufi
Chirurgie Esthétique, Plastique et Réparatrice
SCULPTURE, SMOOTH & SMILE`,
    channel: 'chat',
    active: true,
  },
  devisRappel: {
    key: 'devisRappel',
    title: 'Rappel devis',
    content: `Bonjour Madame,
Je me permets de revenir vers vous suite à l’envoi du devis concernant votre projet chirurgical avec le Dr Chennoufi.
N’ayant pas encore eu de retour de votre part, je souhaitais savoir si le diagnostic proposé, l’intervention envisagée ainsi que le devis transmis correspondent à vos attentes, ou si certains points mériteraient d’être clarifiés.
Nous restons bien entendu entièrement disponibles pour répondre à vos questions, vous apporter des informations complémentaires et, si vous le souhaitez, organiser un échange téléphonique afin de discuter plus sereinement de votre projet et de l’organisation de votre séjour médical.
N’hésitez pas à me faire part de votre retour, même bref; il nous est précieux pour vous accompagner au mieux.
Horaires de travail : Mardi, Mercredi & Jeudi de 09 à 15h (heure locale)
Au plaisir de vous lire,
Bien cordialement,
Houda CHENNOUFI
Conciergerie & coordination patients
Cabinet du Dr Mehdi Chennoufi
Chirurgie Esthétique, Plastique et Réparatrice
SCULPTURE, SMOOTH & SMILE`,
    channel: 'chat',
    active: true,
  },
  confirmationReservation: {
    key: 'confirmationReservation',
    title: 'Confirmation réservation séjour',
    content: `Chère Madame {prenom},

Au nom du Dr CHENNOUFI, je vous remercie encore de la confiance accordée et vous confirme la disponibilité du chirurgien pour votre séjour médical en Tunisie selon les dates suivantes :

•	Arrivée à l'aéroport Tunis Carthage : {dateArrivee}
•	Intervention chirurgicale ({intervention}) : {dateIntervention}
•	Retour en {paysRetour} : {dateDepart}

Je vous invite par ailleurs à réexaminer et mettre en place dès le {dateDebutPreop} le traitement préventif préopératoire indiqué par votre chirurgien dans votre devis N° {numeroDevis} validé ci-dessus et à nous envoyer vos résultats d'examens médicaux ({examensMedicaux}) d'ici le {dateLimiteExamens} comme mentionné dans ce même devis.

D'ici là, je vous rappelle qu'il vous faudra prévoir des bas de contention pour votre retour en avion et commencer à réserver vos séances de drainage lymphatique au retour.

Pour ma part, je vous rappelle que je reste à votre disposition pour de plus amples renseignements et prépare minutieusement votre arrivée. Votre planning de séjour détaillé vous sera envoyé à J-4 de votre arrivée.

Bien cordialement,
Houda Chennoufi
Conciergerie & coordination patients
Cabinet du Dr Mehdi Chennoufi
Chirurgie Esthétique, Plastique et Réparatrice
SCULPTURE, SMOOTH & SMILE`,
    channel: 'chat',
    active: true,
  },
}

function parseLogistiqueMeta(raw?: string | null) {
  const emptyDocs = () => ({
    passport: [] as Array<{ url: string; name: string }>,
    billet: [] as Array<{ url: string; name: string }>,
    devisAccepte: [] as Array<{ url: string; name: string }>,
    bilansPreop: [] as Array<{ url: string; name: string }>,
  })
  const toFiles = (value: unknown): Array<{ url: string; name: string }> => {
    if (!value) return []
    const items = Array.isArray(value) ? value : [value]
    const out: Array<{ url: string; name: string }> = []
    for (const d of items) {
      if (!d || typeof d !== 'object') continue
      const url = typeof (d as { url?: unknown }).url === 'string' ? (d as { url: string }).url.trim() : ''
      const name = typeof (d as { name?: unknown }).name === 'string' ? (d as { name: string }).name.trim() : ''
      if (url && name) out.push({ url, name })
    }
    return out
  }
  if (!raw) {
    return { documents: emptyDocs(), notes: '', dateIntervention: null as string | null }
  }
  try {
    const parsed = JSON.parse(raw) as {
      documents?: Partial<Record<'passport' | 'billet' | 'devisAccepte' | 'bilansPreop', unknown>>
      dateIntervention?: string | null
      notes?: string
    }
    const documents = emptyDocs()
    for (const key of ['passport', 'billet', 'devisAccepte', 'bilansPreop'] as const) {
      documents[key] = toFiles(parsed.documents?.[key])
    }
    const dateIntervention =
      typeof parsed.dateIntervention === 'string' && parsed.dateIntervention.trim()
        ? parsed.dateIntervention.trim()
        : null
    return { documents, notes: parsed.notes ?? '', dateIntervention }
  } catch {
    return { documents: emptyDocs(), notes: raw, dateIntervention: null as string | null }
  }
}

type LogistiqueDbRow = {
  dateArrivee: Date | null
  dateDepart: Date | null
  dateIntervention: Date | null
  hebergement: string | null
  transport: string | null
  accompagnateur: string | null
  notesLogistiques: string | null
}

function formatLogistiqueDateTimeForApi(d: Date | null | undefined): string | null {
  if (!d) return null
  return d.toISOString()
}

function mapLogistiqueForApi(log: LogistiqueDbRow) {
  const parsed = parseLogistiqueMeta(log.notesLogistiques)
  const dateIntervention =
    formatLogistiqueDateTimeForApi(log.dateIntervention)
    ?? (parsed.dateIntervention?.trim() ? parsed.dateIntervention.trim() : null)
  return {
    dateArrivee: formatLogistiqueDateTimeForApi(log.dateArrivee),
    dateDepart: formatLogistiqueDateTimeForApi(log.dateDepart),
    dateIntervention,
    hebergement: log.hebergement ?? null,
    transport: log.transport ?? null,
    accompagnateur: log.accompagnateur ?? null,
    documents: parsed.documents,
    notes: parsed.notes,
  }
}

function applyTemplate(content: string, vars: Record<string, string>) {
  return content
    .split('{prenom}').join(vars.prenom ?? '')
    .split('{nom}').join(vars.nom ?? '')
    .split('{reason}').join(vars.reason ?? '')
}

function notifyGestionnaires(input: {
  titre: string
  message: string
  type?: 'info' | 'warning' | 'success' | 'error'
  lienAction?: string | null
}) {
  // In-app seulement — email gestionnaire = rapport généré uniquement
  return notifyStaff({ role: 'gestionnaire', email: false, ...input })
}

function notifyMedecinsFormulaire(input: {
  titre: string
  message: string
  type?: 'info' | 'warning' | 'success' | 'error'
  lienAction?: string | null
}) {
  return notifyStaff({ role: 'medecin', ...input })
}

function mapPatientListRow<T extends {
  dossierNumber: string
  devis?: Array<{ numeroDevis?: string | null }>
  rapports?: unknown[]
  _count?: { rapports?: number }
}>(patient: T): T & { rapportsCount: number } {
  const numeroDevis = patient.devis?.[0]?.numeroDevis
  const rapportsCount = patient._count?.rapports ?? patient.rapports?.length ?? 0
  return {
    ...patient,
    dossierNumber: resolvePatientReference(patient.dossierNumber, numeroDevis),
    rapportsCount,
  }
}

async function assignNumeroDevisWithRetry(
  createData: Parameters<typeof prisma.devis.create>[0]['data'],
  dossierNumber: string,
): Promise<Awaited<ReturnType<typeof prisma.devis.create>>> {
  const patientId = String(createData.patientId)
  const numeroDevis = await resolveSharedDevisNumber(prisma, patientId, dossierNumber)
  return prisma.devis.create({
    data: { ...createData, numeroDevis },
  })
}

export async function getDashboard(gestionnaireUserId: string) {
  const now = new Date()
  const [
    totalPatients,
    devisEnFlux,
    devisSansReponseCount,
    rdvAConfirmerCount,
    logistiqueCount,
    notifUnread,
    devisATraiter,
    devisSansReponse,
    rdvAConfirmer,
    patientsLogistique,
    funnelData,
  ] = await Promise.all([
    prisma.patient.count({ where: { status: { not: 'abstention' } } }),
    prisma.devis.count({ where: { deletedAt: null, statut: { in: ['brouillon', 'envoye'] } } }),
    prisma.devis.count({ where: { deletedAt: null, statut: 'envoye' } }),
    prisma.agendaEvent.count({
      where: { type: 'rdv', statut: 'planifie', dateDebut: { gte: now } },
    }),
    prisma.patient.count({ where: { status: { in: ['devis_accepte', 'date_reservee', 'logistique'] } } }),
    prisma.notification.count({ where: { userId: gestionnaireUserId, lu: false } }),
    prisma.patient.findMany({
      where: { status: { in: ['rapport_genere', 'rapport_modifie', 'devis_preparation'] } },
      include: { user: { select: { fullName: true } } },
      orderBy: { updatedAt: 'desc' },
      take: 6,
    }),
    prisma.devis.findMany({
      where: { deletedAt: null, statut: 'envoye' },
      select: {
        id: true,
        numeroDevis: true,
        updatedAt: true,
        patient: {
          select: {
            id: true,
            dossierNumber: true,
            user: { select: { fullName: true } },
          },
        },
      },
      orderBy: { updatedAt: 'desc' },
      take: 6,
    }),
    prisma.agendaEvent.findMany({
      where: { type: 'rdv', statut: 'planifie', dateDebut: { gte: now } },
      select: {
        id: true,
        dateDebut: true,
        title: true,
        motif: true,
        patient: {
          select: {
            id: true,
            dossierNumber: true,
            user: { select: { fullName: true } },
          },
        },
      },
      orderBy: { dateDebut: 'asc' },
      take: 6,
    }),
    prisma.patient.findMany({
      where: { status: { in: ['devis_accepte', 'date_reservee', 'logistique'] } },
      select: {
        id: true,
        dossierNumber: true,
        status: true,
        updatedAt: true,
        ville: true,
        pays: true,
        user: { select: { fullName: true } },
      },
      orderBy: { updatedAt: 'desc' },
      take: 8,
    }),
    buildPatientFunnel(),
  ])

  const { aProgrammer, realisees } = await getDashboardInterventions(prisma)

  return {
    stats: {
      totalPatients,
      devisEnCours: devisEnFlux,
      devisSansReponse: devisSansReponseCount,
      rdvAConfirmer: rdvAConfirmerCount,
      logistique: logistiqueCount,
      notifications: notifUnread,
    },
    devisATraiter,
    devisSansReponse: devisSansReponse.map((d) => ({
      id: d.id,
      numeroDevis: d.numeroDevis,
      updatedAt: d.updatedAt.toISOString(),
      patientId: d.patient.id,
      dossierNumber: d.patient.dossierNumber,
      fullName: d.patient.user.fullName,
    })),
    rdvAConfirmer: rdvAConfirmer.map((e) => ({
      id: e.id,
      dateDebut: e.dateDebut.toISOString(),
      title: e.title ?? e.motif ?? 'RDV',
      patientId: e.patient?.id ?? null,
      dossierNumber: e.patient?.dossierNumber ?? null,
      fullName: e.patient?.user.fullName ?? 'Patient',
    })),
    patientsLogistique,
    funnel: funnelData,
    operationsAProgrammer: aProgrammer,
    interventionsRealisees: realisees,
  }
}

export async function getPatients(
  search?: string,
  status?: string,
  creePar?: 'patiente' | 'medecin' | 'gestionnaire' | 'cabinet',
) {
  const statusWhere = buildPatientStatusWhere(status, 'gestionnaire')
  const [patientsRaw, counts] = await Promise.all([
    prisma.patient.findMany({
      where: {
        ...statusWhere,
        ...creeParWhere(creePar),
      },
      include: patientListInclude,
      orderBy: { updatedAt: 'desc' },
    }),
    countDossierBuckets('gestionnaire', creePar),
  ])

  // Champs identité chiffrés : filtre nom/email/tél après déchiffrement (extension Prisma).
  const q = search?.trim().toLowerCase() ?? ''
  const patients = !q
    ? patientsRaw
    : patientsRaw.filter((p) => {
        const name = p.user.fullName?.toLowerCase() ?? ''
        const email = p.user.email?.toLowerCase() ?? ''
        const phone = p.phone?.toLowerCase() ?? ''
        const dossier = p.dossierNumber?.toLowerCase() ?? ''
        const devisHit = p.devis?.some((d) => (d.numeroDevis ?? '').toLowerCase().includes(q))
        return (
          name.includes(q)
          || email.includes(q)
          || phone.includes(q)
          || dossier.includes(q)
          || !!devisHit
        )
      })

  await Promise.all(
    patients
      .filter((p) => p.devis?.[0]?.numeroDevis)
      .map((p) => syncPatientDossierFromDevis(prisma, p.id, p.devis![0].numeroDevis!)),
  )

  return { patients: patients.map(mapPatientListRow), counts }
}

export async function getPatientById(patientId: string) {
  const [patient, rapportSnapshots, logistiqueRow, planningRow] = await Promise.all([
    prisma.patient.findUnique({
    where: { id: patientId },
    include: {
        user: { select: { id: true, fullName: true, email: true, createdAt: true } },
        formulaires: { orderBy: { createdAt: 'desc' } },
        devis: { where: devisActiveWhere, orderBy: { dateCreation: 'desc' } },
        rapports: { orderBy: { createdAt: 'desc' } },
      },
    }),
    prisma.rapportVersion.findMany({
      where: { patientId },
      orderBy: { createdAt: 'asc' },
      select: { rapportId: true, createdAt: true, snapshot: true },
    }),
    prisma.logistique.findUnique({ where: { patientId } }),
    prisma.planningSejour.findUnique({ where: { patientId } }),
  ])
  if (!patient) throw new AppError(404, 'PATIENT_NOT_FOUND', 'Patient introuvable.')
  const numeroDevis = patient.devis[0]?.numeroDevis
  if (numeroDevis) {
    await syncPatientDossierFromDevis(prisma, patientId, numeroDevis)
  }
  const rapports = patient.rapports.map((r) => ({
    ...r,
    versions: rapportSnapshots
      .filter((s) => s.rapportId === r.id)
      .map((s) => {
        const snap = (s.snapshot ?? {}) as Record<string, unknown>
        return {
          createdAt: s.createdAt,
          diagnostic: typeof snap.diagnostic === 'string' ? snap.diagnostic : null,
          interventionsRecommandees: Array.isArray(snap.interventionsRecommandees)
            ? snap.interventionsRecommandees.map(String)
            : [],
          examensDemandes: Array.isArray(snap.examensDemandes)
            ? snap.examensDemandes.map(String)
            : [],
        }
      }),
  }))
  const logistique = logistiqueRow ? mapLogistiqueForApi(logistiqueRow) : null
  const planningSejour = planningRow
    ? {
        id: planningRow.id,
        moisLabel: planningRow.moisLabel,
        statut: planningRow.statut === 'finalise' ? 'finalise' as const : 'brouillon' as const,
        updatedAt: planningRow.updatedAt.toISOString(),
        hasContent: Boolean(planningRow.content?.trim()),
      }
    : null

  return {
    patient: {
      ...mapPatientListRow({
        ...patient,
        rapports,
        dossierNumber: resolvePatientReference(patient.dossierNumber, numeroDevis),
      }),
      logistique,
      planningSejour,
    },
  }
}

function assertPatientReadyForDevis(status: string) {
  // Correction devis autorisée même si le séjour a avancé (sans régresser le dossier).
  const ok = [
    'rapport_genere',
    'rapport_modifie',
    'devis_preparation',
    'devis_envoye',
    'devis_accepte',
    'date_reservee',
    'logistique',
    'intervention',
  ].includes(status)
  if (!ok) {
    throw new AppError(
      400,
      'PATIENT_NOT_READY',
      status === 'nouveau' ||
        status === 'formulaire_en_cours' ||
        status === 'formulaire_complete' ||
        status === 'en_analyse'
        ? 'Rapport médical requis avant devis.'
        : 'Impossible de créer ou modifier un devis à ce stade du dossier.',
    )
  }
}

async function getTemplateMap() {
  const logs = await prisma.auditLog.findMany({
    where: { entity: 'communication_template' },
    orderBy: { createdAt: 'desc' },
    take: 200,
  })

  const map = {} as Record<TemplateKey, TemplateRecord>
  for (const key of TEMPLATE_KEYS) {
    map[key] = {
      ...DEFAULT_TEMPLATES[key],
      updatedAt: new Date(0).toISOString(),
      updatedBy: 'Système',
    }
  }

  for (const l of logs) {
    const key = l.entityId as TemplateKey
    if (!(key in map)) continue
    if (map[key].updatedAt !== new Date(0).toISOString()) continue
    const after = (l.after ?? {}) as Partial<TemplateRecord>
    map[key] = {
      key,
      title: after.title ?? map[key].title,
      content: after.content ?? map[key].content,
      channel: (after.channel as TemplateChannel) ?? map[key].channel,
      active: typeof after.active === 'boolean' ? after.active : map[key].active,
      updatedAt: l.createdAt.toISOString(),
      updatedBy: (after.updatedBy as string) ?? 'Gestionnaire',
    }
  }

  return map
}

/** Accusé de réception formulaire — applique le template Communication. */
export async function dispatchFormulaireAck(input: {
  patientId: string
  patientUserId: string
  patientFullName: string
}) {
  const templates = await getTemplateMap()
  const template = templates.formulaireAck
  if (!template.active) return

  let gestionnaireId: string | undefined
  if (template.channel === 'chat' || template.channel === 'both') {
    const g = await prisma.user.findFirst({
      where: { role: 'gestionnaire' },
      select: { id: true },
      orderBy: { createdAt: 'asc' },
    })
    gestionnaireId = g?.id
  }

  const effective: TemplateRecord =
    (template.channel === 'chat' || template.channel === 'both') && !gestionnaireId
      ? { ...template, channel: 'notification' }
      : template

  if (effective.channel === 'chat' && !gestionnaireId) return

  await dispatchTemplateMessage({
    template: effective,
    patientId: input.patientId,
    patientUserId: input.patientUserId,
    patientFullName: input.patientFullName,
    gestionnaireId: gestionnaireId ?? input.patientUserId,
    notifTitle: 'Formulaire bien reçu',
    notifLink: '/patient/dossier',
  })
}

async function dispatchTemplateMessage(input: {
  template: TemplateRecord
  patientId: string
  patientUserId: string
  patientFullName: string
  gestionnaireId: string
  vars?: Record<string, string>
  notifTitle: string
  notifLink: string
}) {
  if (!input.template.active) return
  const [prenom, ...rest] = input.patientFullName.split(' ')
  const nom = rest.join(' ')
  const content = applyTemplate(input.template.content, {
    prenom: prenom ?? '',
    nom: nom ?? '',
    reason: input.vars?.reason ?? '',
  }).trim()

  if (input.template.channel === 'notification' || input.template.channel === 'both') {
    await createUserNotification({
        userId: input.patientUserId,
        type: 'info',
        titre: input.notifTitle,
        message: content,
        lienAction: input.notifLink,
      kind: 'system',
    })
  }

  if (input.template.channel === 'chat' || input.template.channel === 'both') {
    await prisma.message.create({
      data: {
        patientId: input.patientId,
        expediteurId: input.gestionnaireId,
        expediteurRole: 'gestionnaire',
        contenu: content,
        lu: false,
      },
    })
  }
}

export async function upsertDevisDraft(gestionnaireId: string, patientId: string, input: UpsertDevisDraftInput) {
  const patient = await prisma.patient.findUnique({ where: { id: patientId } })
  if (!patient) throw new AppError(404, 'PATIENT_NOT_FOUND', 'Patient introuvable.')
  assertPatientReadyForDevis(patient.status)

  const lignesJson = input.lignes as never
  const dateValidite = input.dateValidite ? new Date(input.dateValidite) : null

  const latestRapport = await prisma.rapport.findFirst({
    where: { patientId },
    orderBy: { createdAt: 'desc' },
    select: { id: true },
  })
  const rapportId =
    input.rapportId === null
      ? null
      : (input.rapportId ?? latestRapport?.id ?? null)

  const draft = await prisma.devis.findFirst({
    where: { patientId, statut: 'brouillon', ...devisActiveWhere },
    orderBy: { dateCreation: 'desc' },
  })

  const applyDevisUpdate = async (targetId: string, currentNumero: string | null, currentRapportId: string | null) => {
    const updateData: Parameters<typeof prisma.devis.update>[0]['data'] = {
        gestionnaireId,
        lignes: lignesJson,
        total: input.total,
        planningMedical: input.planningMedical ?? null,
        notesSejour: input.notesSejour ?? null,
        currency: input.currency ?? 'EUR',
        ...(dateValidite ? { dateValidite } : {}),
      ...(rapportId && !currentRapportId ? { rapportId } : {}),
    }
    if (!currentNumero) {
      updateData.numeroDevis = await resolveSharedDevisNumber(prisma, patientId, patient.dossierNumber)
    }
    const updated = await prisma.devis.update({
      where: { id: targetId },
      data: updateData,
    })
    if (updateData.numeroDevis && typeof updateData.numeroDevis === 'string') {
      await syncPatientDossierFromDevis(prisma, patientId, updateData.numeroDevis)
    }
    return updated
  }

  // Modifier un brouillon : même n°. Un devis déjà envoyé / accepté n’est jamais écrasé.
  if (input.devisId && !input.nouvelleVersion) {
    const target = await prisma.devis.findFirst({
      where: { id: input.devisId, patientId, ...devisActiveWhere },
    })
    if (!target) throw new AppError(404, 'DEVIS_NOT_FOUND', 'Devis introuvable.')
    if (target.statut === 'brouillon') {
      const devis = await applyDevisUpdate(target.id, target.numeroDevis, target.rapportId)
      if (['rapport_genere', 'rapport_modifie', 'devis_preparation'].includes(patient.status)) {
        await prisma.patient.update({
          where: { id: patientId },
          data: { status: 'devis_preparation' },
        })
      }
      if (devis.numeroDevis) {
        await syncPatientDossierFromDevis(prisma, patientId, devis.numeroDevis)
      }
      return { devis }
    }
  }

  // Un seul brouillon actif par rapport : les auto-saves le mettent à jour.
  // Nouvelle version si : demandé explicitement, pas de brouillon, ou brouillon d’un autre rapport.
  const draftForOtherRapport =
    !!draft &&
    !!rapportId &&
    !!draft.rapportId &&
    draft.rapportId !== rapportId
  const shouldCreateNew = !!input.nouvelleVersion || !draft || draftForOtherRapport

  let devis
  if (!shouldCreateNew && draft) {
    devis = await applyDevisUpdate(draft.id, draft.numeroDevis, draft.rapportId)
  } else {
    const last = await prisma.devis.findFirst({
      where: { patientId, ...devisActiveWhere },
      orderBy: { version: 'desc' },
      select: { version: true },
    })
    const version = (last?.version ?? 0) + 1

    // Nouvelle version : reprendre la lettre personnalisée (corrections texte)
    // de la version source / dernière version envoyée, pour ne pas tout retaper.
    let inheritedCustomContent: string | null = null
    if (input.devisId) {
      const source = await prisma.devis.findFirst({
        where: { id: input.devisId, patientId, ...devisActiveWhere },
        select: { customContent: true },
      })
      const raw = source?.customContent?.trim()
      if (raw) inheritedCustomContent = source!.customContent
    }
    if (!inheritedCustomContent) {
      const previousLetter = await prisma.devis.findFirst({
        where: {
          patientId,
          ...devisActiveWhere,
          customContent: { not: null },
        },
        orderBy: { version: 'desc' },
        select: { customContent: true },
      })
      const raw = previousLetter?.customContent?.trim()
      if (raw) inheritedCustomContent = previousLetter!.customContent
    }

    devis = await assignNumeroDevisWithRetry({
        patientId,
        gestionnaireId,
        statut: 'brouillon',
        version,
        lignes: lignesJson,
        total: input.total,
        planningMedical: input.planningMedical ?? null,
        notesSejour: input.notesSejour ?? null,
        currency: input.currency ?? 'EUR',
        dateValidite,
      rapportId: rapportId ?? undefined,
      ...(inheritedCustomContent ? { customContent: inheritedCustomContent } : {}),
    }, patient.dossierNumber)

    const patientProfile = await prisma.patient.findUnique({
      where: { id: patientId },
      select: { dossierNumber: true, user: { select: { fullName: true } } },
    })
    if (patientProfile) {
      const ref = devis.numeroDevis ?? patientProfile.dossierNumber
      await notifyGestionnaires({
        type: 'success',
        titre: 'Devis généré',
        message: `Un devis a été généré pour ${patientProfile.user.fullName} (${ref}) — total ${input.total} ${input.currency ?? 'EUR'}.`,
        lienAction: `/gestionnaire/devis/${patientId}`,
      })
    }
  }

  if (['rapport_genere', 'rapport_modifie', 'devis_preparation'].includes(patient.status)) {
    await prisma.patient.update({
      where: { id: patientId },
      data: { status: 'devis_preparation' },
    })
  }

  if (devis.numeroDevis) {
    await syncPatientDossierFromDevis(prisma, patientId, devis.numeroDevis)
  }

  return { devis }
}

export async function saveDevisCustomContent(gestionnaireId: string, devisId: string, content: string) {
  const devis = await prisma.devis.findFirst({
    where: { id: devisId, deletedAt: null },
  })
  if (!devis) throw new AppError(404, 'DEVIS_NOT_FOUND', 'Devis introuvable.')

  // Tout gestionnaire peut personnaliser (plusieurs comptes sur le même cabinet)
  await prisma.devis.update({
    where: { id: devisId },
    data: {
      customContent: content,
      gestionnaireId,
    },
  })

  // Pas d’entrée d’audit à chaque autosave de lettre (bruit inutile dans le journal).

  return { ok: true }
}

export async function sendDevis(gestionnaireId: string, devisId: string, html?: string) {
  const devis = await prisma.devis.findFirst({ where: { id: devisId, deletedAt: null } })
  if (!devis) throw new AppError(404, 'DEVIS_NOT_FOUND', 'Devis introuvable.')
  if (devis.gestionnaireId !== gestionnaireId) {
    throw new AppError(403, 'FORBIDDEN', 'Ce devis ne vous appartient pas.')
  }
  if (devis.statut !== 'brouillon') {
    throw new AppError(400, 'DEVIS_NOT_DRAFT', 'Seul un brouillon peut être envoyé.')
  }

  const patient = await prisma.patient.findUnique({
    where: { id: devis.patientId },
    include: { user: { select: { fullName: true, id: true, email: true } } },
  })
  if (!patient) throw new AppError(404, 'PATIENT_NOT_FOUND', 'Patient introuvable.')

  const updated = await prisma.devis.update({
    where: { id: devisId },
    data: { statut: 'envoye', envoyeAt: new Date(), rappelAutoEnvoyeAt: null },
  })

  // Ne pas rétrograder un dossier déjà accepté / en logistique / intervention
  const keepStatus = [
    'devis_accepte',
    'date_reservee',
    'logistique',
    'intervention',
    'post_op',
    'suivi_termine',
  ]
  if (!keepStatus.includes(patient.status)) {
  await prisma.patient.update({
    where: { id: patient.id },
    data: { status: 'devis_envoye' },
  })
  }

  const templates = await getTemplateMap()

  let pieceJointeUrl: string | null = null
  let pieceJointeNom: string | null = null
  if (html?.trim()) {
    try {
      const pdfBuffer = await renderHtmlToPdf(html)
      pieceJointeNom = formatDevisPdfFileName(
        devis.numeroDevis ?? patient.dossierNumber,
        patient.user.fullName,
        devis.version,
      )
      const diskSlug = pieceJointeNom
        .replace(/\.pdf$/i, '')
        .replace(/[^\w.-]+/g, '_')
        .slice(0, 80)
      const filename = `chat-${Date.now()}-${diskSlug || 'Devis'}.pdf`
      await mkdir(UPLOADS_DIR, { recursive: true })
      await persistUploadBytes(path.join(UPLOADS_DIR, filename), pdfBuffer)

      const baseUrl = process.env.API_BASE_URL ?? 'http://localhost:4000'
      pieceJointeUrl = `${baseUrl.replace(/\/$/, '')}/uploads/${filename}`
    } catch (err) {
      console.error('[sendDevis] Échec génération PDF personnalisé:', err)
    }
  }

  await dispatchTemplateMessage({
    template: templates.devisSent,
    patientId: patient.id,
    patientUserId: patient.userId,
    patientFullName: patient.user.fullName,
    gestionnaireId,
    notifTitle: 'Votre devis est disponible',
    notifLink: '/patient/devis',
  })

  if (pieceJointeUrl && pieceJointeNom) {
    await prisma.message.create({
      data: {
        patientId: patient.id,
        expediteurId: gestionnaireId,
        expediteurRole: 'gestionnaire',
        contenu: `Pièce jointe : ${pieceJointeNom}`,
        pieceJointeUrl,
        pieceJointeNom,
        lu: false,
      },
    })
  }

  // Email patient personnalisé (charte Centre Est) + lien espace
  if (patient.user.email?.trim()) {
    await sendDevisReadyEmail({
      to: patient.user.email,
      patientFullName: patient.user.fullName,
    })
  } else {
    console.warn('[sendDevis] Pas d’email patient — notification email ignorée', {
      patientId: patient.id,
    })
  }

  await prisma.auditLog.create({
    data: {
      actorId: gestionnaireId,
      actorRole: 'gestionnaire',
      action: 'status_change',
      entity: 'devis',
      entityId: devisId,
      before: {
        statut: devis.statut,
        patientId: patient.id,
        patientStatus: patient.status,
        numeroDevis: devis.numeroDevis,
        patientName: patient.user.fullName,
        dossierNumber: patient.dossierNumber,
      } as never,
      after: {
        statut: updated.statut,
        patientId: patient.id,
        patientStatus: keepStatus.includes(patient.status) ? patient.status : 'devis_envoye',
        numeroDevis: devis.numeroDevis,
        patientName: patient.user.fullName,
        dossierNumber: patient.dossierNumber,
        kind: 'envoi_devis',
      } as never,
    },
  }).catch(() => undefined)

  const whatsapp = buildDevisWhatsAppPayload({
    phone: patient.phone,
    patientFullName: patient.user.fullName,
    numeroDevis: devis.numeroDevis,
    dossierNumber: patient.dossierNumber,
    version: devis.version,
    storedPdfUrl: pieceJointeUrl,
    publicPdfUrl: publicDevisPdfUrl(devis.id),
  })

  return { devis: updated, whatsapp }
}

async function findLatestDevisPdfUrl(input: {
  patientId: string
  numeroDevis: string | null
  dossierNumber: string
  fullName: string
  version: number
}): Promise<string | null> {
  const pieceJointeNom = formatDevisPdfFileName(
    input.numeroDevis ?? input.dossierNumber,
    input.fullName,
    input.version,
  )
  const exact = await prisma.message.findFirst({
    where: {
      patientId: input.patientId,
      staffOnly: false,
      deletedForAll: false,
      pieceJointeUrl: { not: null },
      pieceJointeNom,
    },
    orderBy: { dateEnvoi: 'desc' },
    select: { pieceJointeUrl: true },
  })
  if (exact?.pieceJointeUrl) return exact.pieceJointeUrl

  const fallback = await prisma.message.findFirst({
    where: {
      patientId: input.patientId,
      staffOnly: false,
      deletedForAll: false,
      pieceJointeUrl: { contains: '/uploads/' },
      pieceJointeNom: { endsWith: '.pdf', mode: 'insensitive' },
    },
    orderBy: { dateEnvoi: 'desc' },
    select: { pieceJointeUrl: true },
  })
  return fallback?.pieceJointeUrl ?? null
}

/** Lien WhatsApp prérempli (numéro patiente + message + PDF du devis concerné). */
export async function getDevisWhatsApp(devisId: string): Promise<{ ok: true } & DevisWhatsAppPayload> {
  const devis = await prisma.devis.findFirst({ where: { id: devisId, deletedAt: null } })
  if (!devis) throw new AppError(404, 'DEVIS_NOT_FOUND', 'Devis introuvable.')

  const patient = await prisma.patient.findUnique({
    where: { id: devis.patientId },
    include: { user: { select: { fullName: true } } },
  })
  if (!patient) throw new AppError(404, 'PATIENT_NOT_FOUND', 'Patient introuvable.')

  const storedPdfUrl = await findLatestDevisPdfUrl({
    patientId: patient.id,
    numeroDevis: devis.numeroDevis,
    dossierNumber: patient.dossierNumber,
    fullName: patient.user.fullName,
    version: devis.version,
  })

  return {
    ok: true,
    ...buildDevisWhatsAppPayload({
      phone: patient.phone,
      patientFullName: patient.user.fullName,
      numeroDevis: devis.numeroDevis,
      dossierNumber: patient.dossierNumber,
      version: devis.version,
      storedPdfUrl,
      publicPdfUrl: publicDevisPdfUrl(devis.id),
    }),
  }
}

/** Rappel chat + PDF de la dernière version envoyée (sans changer le statut devis). */
export async function sendDevisRappel(
  gestionnaireId: string,
  devisId: string,
  input: { contenu: string; html?: string },
) {
  const devis = await prisma.devis.findFirst({
    where: { id: devisId, deletedAt: null },
  })
  if (!devis) throw new AppError(404, 'DEVIS_NOT_FOUND', 'Devis introuvable.')
  if (devis.statut !== 'envoye' && devis.statut !== 'accepte') {
    throw new AppError(400, 'DEVIS_NOT_SENT', 'Le rappel n’est possible que pour un devis déjà envoyé.')
  }

  const contenu = input.contenu.trim()
  if (!contenu) throw new AppError(400, 'EMPTY_MESSAGE', 'Le message de rappel ne peut pas être vide.')

  const patient = await prisma.patient.findUnique({
    where: { id: devis.patientId },
    include: { user: { select: { fullName: true, id: true, email: true } } },
  })
  if (!patient) throw new AppError(404, 'PATIENT_NOT_FOUND', 'Patient introuvable.')

  const pdfAttached = await deliverDevisRappel({
    gestionnaireId,
    patient: {
      id: patient.id,
      dossierNumber: patient.dossierNumber,
      userId: patient.userId,
      email: patient.user.email,
      fullName: patient.user.fullName,
    },
    devis: {
      id: devis.id,
      numeroDevis: devis.numeroDevis,
      version: devis.version,
    },
    contenu,
    html: input.html,
  })

  return {
    ok: true as const,
    devisId: devis.id,
    numeroDevis: devis.numeroDevis,
    version: devis.version,
    pdfAttached,
  }
}

/**
 * Envoie rappel (message + PDF + notif + email) — partagé manuel / auto 72 h.
 * PDF : régénéré depuis `html` si fourni, sinon réutilise la dernière PJ devis du chat.
 */
async function deliverDevisRappel(input: {
  gestionnaireId: string
  patient: {
    id: string
    dossierNumber: string
    userId: string
    email: string | null
    fullName: string
  }
  devis: {
    id: string
    numeroDevis: string | null
    version: number
  }
  contenu: string
  html?: string
}): Promise<boolean> {
  const { gestionnaireId, patient, devis, contenu } = input

  const pieceJointeNom = formatDevisPdfFileName(
    devis.numeroDevis ?? patient.dossierNumber,
    patient.fullName,
    devis.version,
  )

  let pieceJointeUrl: string | null = null
  let pdfAttached = false
  if (input.html?.trim()) {
    try {
      const pdfBuffer = await renderHtmlToPdf(input.html)
      const diskSlug = pieceJointeNom
        .replace(/\.pdf$/i, '')
        .replace(/[^\w.-]+/g, '_')
        .slice(0, 80)
      const filename = `chat-${Date.now()}-${diskSlug || 'Devis'}.pdf`
      await mkdir(UPLOADS_DIR, { recursive: true })
      await persistUploadBytes(path.join(UPLOADS_DIR, filename), pdfBuffer)

      const baseUrl = process.env.API_BASE_URL ?? 'http://localhost:4000'
      pieceJointeUrl = `${baseUrl.replace(/\/$/, '')}/uploads/${filename}`
      pdfAttached = true
    } catch (err) {
      console.error('[deliverDevisRappel] Échec génération PDF:', err)
    }
  }

  if (!pdfAttached) {
    const existing = await prisma.message.findFirst({
      where: {
        patientId: patient.id,
        staffOnly: false,
        deletedForAll: false,
        pieceJointeUrl: { not: null },
        pieceJointeNom,
      },
      orderBy: { dateEnvoi: 'desc' },
      select: { pieceJointeUrl: true },
    })
    if (existing?.pieceJointeUrl) {
      pieceJointeUrl = existing.pieceJointeUrl
      pdfAttached = true
    }
  }

  await prisma.message.create({
    data: {
      patientId: patient.id,
      expediteurId: gestionnaireId,
      expediteurRole: 'gestionnaire',
      contenu,
      lu: false,
    },
  })

  if (pdfAttached && pieceJointeUrl) {
    await prisma.message.create({
      data: {
        patientId: patient.id,
        expediteurId: gestionnaireId,
        expediteurRole: 'gestionnaire',
        contenu: `Pièce jointe : ${pieceJointeNom}`,
        pieceJointeUrl,
        pieceJointeNom,
        lu: false,
      },
    })
  }

  await createUserNotification({
    userId: patient.userId,
    titre: 'Rappel concernant votre devis',
    message: 'L’équipe vous a renvoyé un message avec votre devis. Consultez la discussion.',
    type: 'info',
    lienAction: '/patient/chat',
  }).catch(() => undefined)

  if (patient.email?.trim()) {
    await sendDevisRappelEmail({
      to: patient.email,
      patientFullName: patient.fullName,
    })
  } else {
    console.warn('[deliverDevisRappel] Pas d’email patient — notification email ignorée', {
      patientId: patient.id,
    })
  }

  return pdfAttached
}

const DEVIS_RAPPEL_AUTO_MS = 72 * 60 * 60 * 1000

/**
 * Job : 72 h après envoi du devis → rappel chat + PDF + email (une seule fois).
 * Le bouton manuel reste disponible pour d’autres rappels.
 */
export async function processDevisRappelsAuto(): Promise<{ checked: number; sent: number }> {
  const cutoff = new Date(Date.now() - DEVIS_RAPPEL_AUTO_MS)
  const candidates = await prisma.devis.findMany({
    where: {
      deletedAt: null,
      statut: 'envoye',
      envoyeAt: { lte: cutoff },
      rappelAutoEnvoyeAt: null,
      patient: { status: 'devis_envoye' },
    },
    include: {
      patient: {
        include: { user: { select: { fullName: true, id: true, email: true } } },
      },
    },
    take: 40,
    orderBy: { envoyeAt: 'asc' },
  })

  let sent = 0
  if (candidates.length === 0) return { checked: 0, sent: 0 }

  const templates = await getTemplateMap()
  const template = templates.devisRappel
  if (!template.active) {
    return { checked: candidates.length, sent: 0 }
  }

  for (const devis of candidates) {
    const claimed = await prisma.devis.updateMany({
      where: {
        id: devis.id,
        rappelAutoEnvoyeAt: null,
        statut: 'envoye',
        deletedAt: null,
      },
      data: { rappelAutoEnvoyeAt: new Date() },
    })
    if (claimed.count === 0) continue

    try {
      const fullName = devis.patient.user.fullName
      const parts = fullName.trim().split(/\s+/)
      const contenu = applyTemplate(template.content, {
        prenom: parts[0] ?? '',
        nom: parts.slice(1).join(' '),
        reason: '',
      }).trim()
      if (!contenu) {
        await prisma.devis.update({
          where: { id: devis.id },
          data: { rappelAutoEnvoyeAt: null },
        })
        continue
      }

      await deliverDevisRappel({
        gestionnaireId: devis.gestionnaireId,
        patient: {
          id: devis.patient.id,
          dossierNumber: devis.patient.dossierNumber,
          userId: devis.patient.userId,
          email: devis.patient.user.email,
          fullName,
        },
        devis: {
          id: devis.id,
          numeroDevis: devis.numeroDevis,
          version: devis.version,
        },
        contenu,
      })

      await prisma.auditLog.create({
        data: {
          actorId: devis.gestionnaireId,
          actorRole: 'gestionnaire',
          action: 'create',
          entity: 'devis_rappel_auto',
          entityId: devis.id,
          after: {
            patientId: devis.patientId,
            envoyeAt: devis.envoyeAt?.toISOString() ?? null,
            pdfFromChat: true,
          } as never,
        },
      }).catch(() => undefined)

      sent += 1
    } catch (err) {
      console.error('[processDevisRappelsAuto] échec', devis.id, err)
      await prisma.devis.update({
        where: { id: devis.id },
        data: { rappelAutoEnvoyeAt: null },
      }).catch(() => undefined)
    }
  }

  return { checked: candidates.length, sent }
}

/**
 * Notifie le(s) médecin(s) pour générer un *nouveau* rapport (sans écraser l’ancien).
 * Envoie aussi un message interne dans le chat du dossier (visible équipe uniquement).
 */
export async function requestRapportUpdate(
  gestionnaireId: string,
  patientId: string,
  input: { message: string; changementDemande?: string },
) {
  const message = input.message.trim()
  const changement = input.changementDemande?.trim() ?? ''
  if (!message) throw new AppError(400, 'EMPTY_MESSAGE', 'Le message ne peut pas être vide.')

  const patient = await prisma.patient.findUnique({
    where: { id: patientId },
    include: { user: { select: { fullName: true } } },
  })
  if (!patient) throw new AppError(404, 'PATIENT_NOT_FOUND', 'Patient introuvable.')

  const medecins = await prisma.user.findMany({
    where: { role: 'medecin' },
    select: { id: true },
  })
  if (medecins.length === 0) {
    throw new AppError(404, 'MEDECIN_NOT_FOUND', 'Aucun compte médecin trouvé.')
  }

  const titre = 'Demande de nouveau rapport'
  const lienAction = `/medecin/chat?channel=equipe&patientId=${patientId}`
  const lienDossier = `/medecin/patients/${patientId}?tab=rapport&nouveau=1`

  const chatMessage = changement
    ? [message, '', 'Retour de la patiente :', changement].join('\n')
    : message

  const notifMessage = changement
    ? `${patient.user.fullName} (${patient.dossierNumber}) — ${changement.slice(0, 180)}`
    : (message.length <= 320
      ? message
      : `Nouveau rapport demandé pour ${patient.user.fullName} (${patient.dossierNumber}).`)

  await prisma.patient.update({
    where: { id: patientId },
    data: { pendingRapportChangeNote: changement || null },
  })

  // 1) Message dans le chat du dossier (interne — pas visible patiente)
  await sendStaffOnlyMessage(gestionnaireId, patientId, chatMessage)

  // 2) Notification cloche + email (lien vers le chat du dossier)
  await Promise.all(
    medecins.map((m) =>
      createUserNotification({
        userId: m.id,
        type: 'warning',
        titre,
        message: notifMessage,
        lienAction,
        kind: 'system',
      }),
    ),
  )

  await sendNotificationEmail({
    titre,
    message: notifMessage,
    lienAction: lienDossier,
    audience: 'medecin',
  }).catch((err) => {
    console.warn('[requestRapportUpdate] Email médecin non envoyé', err)
  })

  await prisma.auditLog.create({
    data: {
      actorId: gestionnaireId,
      actorRole: 'gestionnaire',
      action: 'create',
      entity: 'notification',
      entityId: patientId,
      after: {
        kind: 'demande_maj_rapport',
        patientId,
        dossierNumber: patient.dossierNumber,
        patientName: patient.user.fullName,
        changementDemande: changement,
        via: 'chat+notification',
      } as never,
    },
  })

  return {
    ok: true as const,
    patientId,
    dossierNumber: patient.dossierNumber,
    fullName: patient.user.fullName,
  }
}

export async function refuseDevis(gestionnaireId: string, devisId: string, input: RefuseDevisInput) {
  const devis = await prisma.devis.findUnique({
    where: { id: devisId },
    include: { patient: { include: { user: { select: { fullName: true, id: true } } } } },
  })
  if (!devis) throw new AppError(404, 'DEVIS_NOT_FOUND', 'Devis introuvable.')
  if (devis.gestionnaireId !== gestionnaireId) {
    throw new AppError(403, 'FORBIDDEN', 'Ce devis ne vous appartient pas.')
  }
  if (!['brouillon', 'envoye'].includes(devis.statut)) {
    throw new AppError(400, 'DEVIS_FINAL', 'Ce devis ne peut plus être refusé.')
  }

  const updated = await prisma.devis.update({
    where: { id: devisId },
    data: { statut: 'refuse' },
  })

  const reasonText = input.reason?.trim() ?? ''
  const templates = await getTemplateMap()
  await dispatchTemplateMessage({
    template: templates.refus,
    patientId: devis.patient.id,
    patientUserId: devis.patient.userId,
    patientFullName: devis.patient.user.fullName,
    gestionnaireId,
    vars: { reason: reasonText ? `Motif transmis: ${reasonText}.` : '' },
    notifTitle: 'Mise à jour concernant votre devis',
    notifLink: '/patient/chat',
  })

  await prisma.auditLog.create({
    data: {
      actorId: gestionnaireId,
      actorRole: 'gestionnaire',
      action: 'status_change',
      entity: 'devis',
      entityId: devisId,
      before: {
        statut: devis.statut,
        patientId: devis.patientId,
        numeroDevis: devis.numeroDevis,
        patientName: devis.patient.user.fullName,
        dossierNumber: devis.patient.dossierNumber,
      } as never,
      after: {
        statut: updated.statut,
        patientId: devis.patientId,
        numeroDevis: devis.numeroDevis,
        patientName: devis.patient.user.fullName,
        dossierNumber: devis.patient.dossierNumber,
        reason: reasonText || null,
        kind: 'refus_devis',
      } as never,
    },
  }).catch(() => undefined)

  return { devis: updated }
}

/** Houda saisit l’acceptation (téléphone / WhatsApp) — débloque le planning séjour. */
export async function acceptDevis(gestionnaireId: string, devisId: string) {
  const devis = await prisma.devis.findFirst({
    where: { id: devisId, deletedAt: null },
    include: { patient: { include: { user: { select: { fullName: true } } } } },
  })
  if (!devis) throw new AppError(404, 'DEVIS_NOT_FOUND', 'Devis introuvable.')
  if (devis.gestionnaireId !== gestionnaireId) {
    throw new AppError(403, 'FORBIDDEN', 'Ce devis ne vous appartient pas.')
  }
  if (devis.statut === 'accepte') {
    return { devis }
  }
  if (devis.statut !== 'envoye') {
    throw new AppError(400, 'DEVIS_NOT_SENT', 'Seul un devis déjà envoyé peut être marqué comme accepté.')
  }

  const updated = await prisma.devis.update({
    where: { id: devisId },
    data: { statut: 'accepte' },
  })

  const superseded = await supersedeOtherAcceptedDevis(devis.patientId, devisId)

  const unlockStatuses = ['devis_envoye', 'devis_preparation', 'rapport_genere', 'rapport_modifie']
  if (unlockStatuses.includes(devis.patient.status)) {
    await prisma.patient.update({
      where: { id: devis.patientId },
      data: { status: 'devis_accepte' },
    })
  }

  await prisma.auditLog.create({
    data: {
      actorId: gestionnaireId,
      actorRole: 'gestionnaire',
      action: 'status_change',
      entity: 'devis',
      entityId: devisId,
      before: {
        statut: devis.statut,
        patientId: devis.patientId,
        patientStatus: devis.patient.status,
        numeroDevis: devis.numeroDevis,
        patientName: devis.patient.user.fullName,
        dossierNumber: devis.patient.dossierNumber,
      } as never,
      after: {
        statut: updated.statut,
        patientId: devis.patientId,
        patientStatus: devis.patient.status,
        numeroDevis: devis.numeroDevis,
        patientName: devis.patient.user.fullName,
        dossierNumber: devis.patient.dossierNumber,
        source: 'gestionnaire',
        kind: 'acceptation_devis',
        supersededCount: superseded.count,
      } as never,
    },
  }).catch(() => undefined)

  await notifyStaff({
    role: 'medecin',
    email: false,
    type: 'success',
    titre: 'Devis accepté',
    message:
      `${devis.patient.user.fullName} (${devis.patient.dossierNumber}) : confirmation saisie par la gestionnaire (téléphone / WhatsApp). Planning séjour disponible.`,
    lienAction: `/medecin/patients/${devis.patientId}`,
  }).catch(() => undefined)

  return { devis: updated }
}

/**
 * Annule une acceptation saisie par erreur : devis → « envoyé »,
 * dossier → « devis envoyé » si encore au stade accepté.
 */
export async function cancelAcceptDevis(gestionnaireId: string, devisId: string) {
  const devis = await prisma.devis.findFirst({
    where: { id: devisId, deletedAt: null },
    include: { patient: { include: { user: { select: { fullName: true } } } } },
  })
  if (!devis) throw new AppError(404, 'DEVIS_NOT_FOUND', 'Devis introuvable.')
  if (devis.gestionnaireId !== gestionnaireId) {
    throw new AppError(403, 'FORBIDDEN', 'Ce devis ne vous appartient pas.')
  }
  if (devis.statut !== 'accepte') {
    throw new AppError(400, 'DEVIS_NOT_ACCEPTED', 'Seul un devis accepté peut être remis en « envoyé ».')
  }

  // Après intervention / clôture : trop tard pour annuler l’acceptation.
  // Avant (y compris logistique / date) : OK — ex. patiente qui annule le deal.
  const blockedStatuses = ['post_op', 'suivi_termine'] as const
  if (blockedStatuses.includes(devis.patient.status as (typeof blockedStatuses)[number])) {
    throw new AppError(
      400,
      'DOSSIER_TOO_FAR',
      'Le dossier est en post-op ou terminé : impossible d’annuler l’acceptation.',
    )
  }

  const updated = await prisma.devis.update({
    where: { id: devisId },
    data: { statut: 'envoye' },
  })

  // Deal annulé / acceptation retirée → dossier repart au stade « devis envoyé »
  // (sauf abstention : on ne change que le devis, le classement reste).
  let patientStatusAfter = devis.patient.status
  const regressStatuses = [
    'devis_accepte',
    'date_reservee',
    'logistique',
    'intervention',
  ] as const
  if (regressStatuses.includes(devis.patient.status as (typeof regressStatuses)[number])) {
    await prisma.patient.update({
      where: { id: devis.patientId },
      data: { status: 'devis_envoye' },
    })
    patientStatusAfter = 'devis_envoye'
  }

  await prisma.auditLog.create({
    data: {
      actorId: gestionnaireId,
      actorRole: 'gestionnaire',
      action: 'status_change',
      entity: 'devis',
      entityId: devisId,
      before: {
        statut: devis.statut,
        patientId: devis.patientId,
        patientStatus: devis.patient.status,
        numeroDevis: devis.numeroDevis,
        patientName: devis.patient.user.fullName,
        dossierNumber: devis.patient.dossierNumber,
      } as never,
      after: {
        statut: updated.statut,
        patientId: devis.patientId,
        patientStatus: patientStatusAfter,
        numeroDevis: devis.numeroDevis,
        patientName: devis.patient.user.fullName,
        dossierNumber: devis.patient.dossierNumber,
        source: 'gestionnaire_annulation_acceptation',
        kind: 'annulation_acceptation',
      } as never,
    },
  }).catch(() => undefined)

  return { devis: updated }
}

export async function deleteDevis(gestionnaireId: string, devisId: string) {
  const devis = await prisma.devis.findFirst({
    where: { id: devisId, deletedAt: null },
    include: {
      patient: {
        include: { user: { select: { fullName: true } } },
      },
    },
  })
  if (!devis) throw new AppError(404, 'DEVIS_NOT_FOUND', 'Devis introuvable.')

  const pieceJointeNom = formatDevisPdfFileName(
    devis.numeroDevis ?? devis.patient.dossierNumber,
    devis.patient.user.fullName,
    devis.version,
  )

  await prisma.$transaction(async (tx) => {
    // Uniquement la version sélectionnée
    await tx.devis.update({
      where: { id: devisId },
      data: { deletedAt: new Date() },
    })

    const [remaining, rapportsCount] = await Promise.all([
      tx.devis.findMany({
        where: { patientId: devis.patientId, deletedAt: null },
        select: { statut: true, dateCreation: true },
        orderBy: { dateCreation: 'desc' },
      }),
      tx.rapport.count({ where: { patientId: devis.patientId } }),
    ])

    let nextStatus = devis.patient.status
    if (remaining.some((d) => d.statut === 'accepte')) nextStatus = 'devis_accepte'
    else if (remaining.some((d) => d.statut === 'envoye')) nextStatus = 'devis_envoye'
    else if (remaining.some((d) => d.statut === 'brouillon')) nextStatus = 'devis_preparation'
    else if (rapportsCount > 0) nextStatus = 'rapport_genere'
    else nextStatus = 'en_analyse'

    if (nextStatus !== devis.patient.status) {
      await tx.patient.update({
        where: { id: devis.patientId },
        data: { status: nextStatus },
      })
    }
  })

  // Chat : retirer du fil uniquement le PDF de CETTE version (pas les autres envois)
  await softDeleteDevisPdfMessages(devis.patientId, {
    numeroDevis: devis.numeroDevis,
    dossierNumber: devis.patient.dossierNumber,
    pieceJointeNom,
    version: devis.version,
    patientFullName: devis.patient.user.fullName,
  }).catch((err) => {
    console.error('[deleteDevis] Échec retrait PDF chat:', err)
  })

  await prisma.auditLog.create({
    data: {
      actorId: gestionnaireId,
      actorRole: 'gestionnaire',
      action: 'delete',
      entity: 'devis',
      entityId: devisId,
      before: {
        patientId: devis.patientId,
        statut: devis.statut,
        numeroDevis: devis.numeroDevis,
        version: devis.version,
        total: devis.total,
        softDelete: true,
        chatPdfRemoved: true,
        patientName: devis.patient.user.fullName,
        dossierNumber: devis.patient.dossierNumber,
        kind: 'suppression_devis',
      } as never,
    },
  }).catch(() => undefined)

  return { deleted: true as const, softDeleted: true as const }
}

/** Liste des devis soft-supprimés (archivage gestionnaire). */
export async function listDeletedDevis() {
  const rows = await prisma.devis.findMany({
    where: { deletedAt: { not: null } },
    include: {
      patient: {
        select: {
          id: true,
          dossierNumber: true,
          user: { select: { fullName: true, email: true } },
        },
      },
    },
    orderBy: { deletedAt: 'desc' },
  })

  return {
    devis: rows.map((d) => ({
      id: d.id,
      numeroDevis: d.numeroDevis,
      statut: d.statut,
      version: d.version,
      total: d.total,
      currency: d.currency,
      dateCreation: d.dateCreation.toISOString(),
      deletedAt: d.deletedAt!.toISOString(),
      patient: {
        id: d.patient.id,
        dossierNumber: d.patient.dossierNumber,
        fullName: d.patient.user.fullName,
        email: d.patient.user.email,
      },
    })),
  }
}

export async function deletePatientByGestionnaire(actorId: string, patientId: string) {
  const patient = await prisma.patient.findUnique({
    where: { id: patientId },
    include: {
      user: { select: { id: true, fullName: true, email: true } },
    },
  })
  if (!patient) throw new AppError(404, 'PATIENT_NOT_FOUND', 'Patient introuvable.')

  await prisma.user.delete({ where: { id: patient.userId } })

  await prisma.auditLog.create({
    data: {
      actorId,
      actorRole: 'gestionnaire',
      action: 'delete',
      entity: 'patient',
      entityId: patientId,
      before: {
        dossierNumber: patient.dossierNumber,
        fullName: patient.user.fullName,
        email: patient.user.email,
      } as never,
    },
  }).catch(() => undefined)

  return { deleted: true as const }
}

export async function updatePatientStatus(actorId: string, patientId: string, input: UpdatePatientStatusInput) {
  const patient = await prisma.patient.findUnique({ where: { id: patientId } })
  if (!patient) throw new AppError(404, 'PATIENT_NOT_FOUND', 'Patient introuvable.')

  const goingToAbstention = input.status === 'abstention' && patient.status !== 'abstention'
  const leavingAbstention = patient.status === 'abstention' && input.status !== 'abstention'

  const updated = await prisma.patient.update({
    where: { id: patientId },
    data: {
      status: input.status,
      ...(goingToAbstention
        ? { statusBeforeAbstention: patient.status }
        : leavingAbstention
          ? { statusBeforeAbstention: null }
          : {}),
    },
  })

  await prisma.auditLog.create({
    data: {
      actorId,
      actorRole: 'gestionnaire',
      action: 'status_change',
      entity: 'patient',
      entityId: patientId,
      before: { status: patient.status } as never,
      after: { status: updated.status } as never,
    },
  }).catch(() => undefined)

  return { patient: updated }
}

function emptyToNull(value: string | null | undefined): string | null | undefined {
  if (value === undefined) return undefined
  const t = (value ?? '').trim()
  return t.length > 0 ? t : null
}

function parseIsoDateOnly(raw: unknown): Date | null {
  if (typeof raw !== 'string') return null
  const m = raw.trim().match(/^(\d{4})-(\d{2})-(\d{2})/)
  if (!m) return null
  const d = new Date(Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3])))
  return Number.isNaN(d.getTime()) ? null : d
}

export async function updatePatientFiche(actorId: string, patientId: string, input: UpdatePatientFicheInput) {
  const patient = await prisma.patient.findUnique({
    where: { id: patientId },
    include: {
      user: { select: { id: true, fullName: true, email: true } },
      formulaires: { orderBy: { createdAt: 'desc' }, take: 1 },
    },
  })
  if (!patient) throw new AppError(404, 'PATIENT_NOT_FOUND', 'Patient introuvable.')

  const before = {
    fullName: patient.user.fullName,
    email: patient.user.email,
    phone: patient.phone,
    ville: patient.ville,
    pays: patient.pays,
    nationalite: patient.nationalite,
    sourceContact: patient.sourceContact,
    formulaireId: patient.formulaires[0]?.id ?? null,
  }

  if (input.identity) {
    const identity = input.identity
    const nextEmail = identity.email?.trim().toLowerCase()
    if (nextEmail && nextEmail !== patient.user.email.toLowerCase()) {
      const emailTaken = await prisma.user.findUnique({
        where: { emailBlind: blindIndex(normalizeEmail(nextEmail)) },
        select: { id: true },
      })
      if (emailTaken) throw new AppError(409, 'EMAIL_TAKEN', 'Un compte existe déjà avec cet email.')
    }

    const nextPhone = emptyToNull(identity.phone)
    if (nextPhone && isTunisianPhone(nextPhone)) {
      throw new AppError(400, 'PHONE_TN_BLOCKED', TUNISIA_PHONE_BLOCK_MESSAGE)
    }

    if (identity.fullName !== undefined || identity.email !== undefined) {
      await prisma.user.update({
        where: { id: patient.userId },
        data: {
          ...(identity.fullName !== undefined && { fullName: identity.fullName.trim() }),
          ...(nextEmail
            ? { email: nextEmail, emailBlind: blindIndex(normalizeEmail(nextEmail)) }
            : {}),
        },
      })
    }

    await prisma.patient.update({
      where: { id: patientId },
      data: {
        ...(identity.phone !== undefined && { phone: nextPhone ?? null }),
        ...(identity.ville !== undefined && { ville: emptyToNull(identity.ville) ?? null }),
        ...(identity.pays !== undefined && { pays: emptyToNull(identity.pays) ?? null }),
        ...(identity.nationalite !== undefined && { nationalite: emptyToNull(identity.nationalite) ?? null }),
        ...(identity.sourceContact !== undefined && { sourceContact: emptyToNull(identity.sourceContact) ?? null }),
      },
    })

    if (identity.sourceContact !== undefined && patient.formulaires[0]) {
      const latest = patient.formulaires[0]
      const payload = (latest.payload ?? {}) as Record<string, unknown>
      const src = emptyToNull(identity.sourceContact)
      await prisma.formulaire.update({
        where: { id: latest.id },
        data: {
          payload: {
            ...payload,
            sourceContact: src ?? undefined,
          } as never,
        },
      })
    }
  }

  if (input.formulairePayload) {
    const payload = input.formulairePayload as Record<string, unknown>
    const latest = patient.formulaires[0]
    if (latest) {
      await prisma.formulaire.update({
        where: { id: latest.id },
        data: { payload: payload as never },
      })
    } else {
      await prisma.formulaire.create({
        data: {
          patientId,
          status: 'submitted',
          submittedAt: new Date(),
          payload: payload as never,
        },
      })
      if (patient.status === 'nouveau' || patient.status === 'formulaire_en_cours') {
        await prisma.patient.update({
          where: { id: patientId },
          data: { status: 'formulaire_complete' },
        })
        await notifyMedecinsFormulaire({
          type: 'info',
          titre: 'Formulaire patient complété',
          message: `${patient.user.fullName} (${patient.dossierNumber}) : formulaire saisi par la gestionnaire.`,
          lienAction: `/medecin/patients/${patientId}`,
        })
      }
    }

    const src = typeof payload.sourceContact === 'string' ? payload.sourceContact.trim() : ''
    const dateNaissance = parseIsoDateOnly(payload.dateNaissance)
    const nationalite = typeof payload.nationalite === 'string' ? payload.nationalite.trim() : ''
    await prisma.patient.update({
      where: { id: patientId },
      data: {
        ...(src ? { sourceContact: src } : {}),
        ...(dateNaissance ? { dateNaissance } : {}),
        ...(nationalite ? { nationalite } : {}),
      },
    })
  }

  await prisma.auditLog.create({
    data: {
      actorId,
      actorRole: 'gestionnaire',
      action: 'update',
      entity: 'patient_fiche',
      entityId: patientId,
      before: before as never,
      after: {
        identity: input.identity ?? null,
        formulaireUpdated: Boolean(input.formulairePayload),
      } as never,
    },
  }).catch(() => undefined)

  return getPatientById(patientId)
}

export async function getLogistiquePatients() {
  const patients = await prisma.patient.findMany({
    where: { status: { in: ['devis_accepte', 'date_reservee', 'logistique', 'intervention', 'post_op', 'suivi_termine'] } },
    include: { user: { select: { fullName: true, email: true } } },
    orderBy: { updatedAt: 'desc' },
  })

  const rows = await prisma.logistique.findMany({
    where: { patientId: { in: patients.map((p) => p.id) } },
  })
  const map = new Map(rows.map((l) => [l.patientId, l]))

  return {
    patients: patients.map((p) => {
      const log = map.get(p.id)
      return {
        id: p.id,
        dossierNumber: p.dossierNumber,
        status: p.status,
        ville: p.ville,
        pays: p.pays,
        user: p.user,
        logistique: log ? mapLogistiqueForApi(log) : null,
      }
    }),
  }
}

/** Extrait un titre court d'intervention à partir du rapport et/ou du devis.
 *  Ordre de priorité : interventionsRecommandees du rapport → planningMedical → défaut. */
function extractInterventionMotif(
  interventionsRecommandees: string[] | null | undefined,
  planningMedical: string | null | undefined,
): string {
  // 1. Interventions recommandées du rapport médical (source la plus précise)
  const interventions = (interventionsRecommandees ?? []).map((s) => s.trim()).filter(Boolean)
  if (interventions.length > 0) return interventions.join(' + ').slice(0, 160)

  // 2. planningMedical du devis (strip HTML)
  if (planningMedical?.trim()) {
    const text = planningMedical
      .replace(/<[^>]+>/g, ' ')
      .replace(/&[a-z]+;/gi, ' ')
      .replace(/\s+/g, ' ')
      .trim()
    const firstLine = text.split(/[.\n\r]/)[0]?.trim() ?? ''
    if (firstLine.length >= 5 && firstLine.length <= 120) return firstLine
    if (text.length >= 5) return text.slice(0, 120).trim()
  }

  return 'Intervention chirurgicale'
}

export async function upsertLogistique(gestionnaireId: string, patientId: string, input: LogistiqueInput) {
  const patient = await prisma.patient.findUnique({
    where: { id: patientId },
    include: { user: { select: { fullName: true } } },
  })
  if (!patient) throw new AppError(404, 'PATIENT_NOT_FOUND', 'Patient introuvable.')

  const previousLog = await prisma.logistique.findUnique({
    where: { patientId },
    select: { dateArrivee: true, notesLogistiques: true },
  })
  // Notes spéciales : si le client ne les envoie pas, on conserve celles déjà enregistrées.
  const notes = typeof input.notes === 'string'
    ? input.notes.trim()
    : parseLogistiqueMeta(previousLog?.notesLogistiques ?? null).notes
  const notesLogistiques = JSON.stringify({
    documents: input.documents,
    notes,
  })
  const nextArrivee = input.dateArrivee ? new Date(input.dateArrivee) : null
  const arrivalChanged = (previousLog?.dateArrivee?.getTime() ?? null) !== (nextArrivee?.getTime() ?? null)

  const row = await prisma.logistique.upsert({
    where: { patientId },
    update: {
      dateArrivee: nextArrivee,
      dateDepart: input.dateDepart ? new Date(input.dateDepart) : null,
      dateIntervention: input.dateIntervention ? new Date(input.dateIntervention) : null,
      notesLogistiques,
      ...(arrivalChanged ? { rappelPlanningJ7At: null } : {}),
    },
    create: {
      patientId,
      dateArrivee: input.dateArrivee ? new Date(input.dateArrivee) : null,
      dateDepart: input.dateDepart ? new Date(input.dateDepart) : null,
      dateIntervention: input.dateIntervention ? new Date(input.dateIntervention) : null,
      notesLogistiques,
    },
  })

  // ── Agenda : créer / mettre à jour l'événement intervention du Dr ────────
  if (input.dateIntervention) {
    try {
      await upsertInterventionAgendaEvent({
        patientId,
        patientFullName: patient.user.fullName,
        dossierNumber: patient.dossierNumber,
        dateIntervention: new Date(input.dateIntervention),
      })
    } catch (err) {
      logger.error({ err, patientId }, '[agenda] upsert intervention event failed')
    }
  }
  // ────────────────────────────────────────────────────────────────────────

  const complete =
    input.documents.passport.length > 0
    && input.documents.billet.length > 0
    && input.documents.devisAccepte.length > 0
    && input.documents.bilansPreop.length > 0
    && Boolean(input.dateArrivee)
    && Boolean(input.dateDepart)
    && Boolean(input.dateIntervention)

  if (complete) {
    // Quand la checklist est complète, le dossier passe à l'étape intervention.
    if (patient.status !== 'intervention') {
    await prisma.patient.update({
      where: { id: patientId },
        data: { status: 'intervention' },
    })

    const med = await prisma.user.findFirst({ where: { role: 'medecin' }, select: { id: true } })
    if (med) {
        await createUserNotification({
          userId: med.id,
          type: 'info',
          titre: 'Logistique prête',
          message: `La logistique de ${patient.user.fullName} est prête. Le dossier est prêt pour l'étape intervention.`,
          lienAction: `/medecin/patients/${patientId}`,
          kind: 'system',
        })
      }
    }
  } else if (patient.status === 'date_reservee' || patient.status === 'devis_accepte') {
    // Si la logistique est en cours, on explicite l'étape "logistique".
    await prisma.patient.update({
      where: { id: patientId },
      data: { status: 'logistique' },
    })
  }

  await prisma.auditLog.create({
    data: {
      actorId: gestionnaireId,
      actorRole: 'gestionnaire',
      action: 'update',
      entity: 'logistique',
      entityId: row.id,
      after: {
        patientId,
        documents: input.documents,
        dateArrivee: input.dateArrivee ?? null,
        dateDepart: input.dateDepart ?? null,
        dateIntervention: input.dateIntervention ?? null,
      } as never,
    },
  })

  return { ok: true as const }
}

/** Crée ou met à jour l'événement agenda "intervention" lié à un patient.
 *  Identifié par la note sentinel `__src:logistique__` pour le distinguer
 *  des RDV manuels. Pushé vers Google Calendar si lié. */
async function upsertInterventionAgendaEvent(input: {
  patientId: string
  patientFullName: string
  dossierNumber: string
  dateIntervention: Date
}): Promise<void> {
  const SENTINEL = '__src:logistique__'

  // Trouver le médecin (premier médecin du compte)
  const medecin = await prisma.user.findFirst({
    where: { role: 'medecin' },
    select: { id: true },
    orderBy: { createdAt: 'asc' },
  })
  if (!medecin) return

  // Nom de l'intervention depuis le rapport lié au dernier devis accepté
  const acceptedDevis = await prisma.devis.findFirst({
    where: { patientId: input.patientId, statut: 'accepte', deletedAt: null },
    orderBy: { dateCreation: 'desc' },
    select: { rapportId: true, planningMedical: true },
  })
  let interventionsRecommandees: string[] | null = null
  if (acceptedDevis?.rapportId) {
    const rapport = await prisma.rapport.findUnique({
      where: { id: acceptedDevis.rapportId },
      select: { interventionsRecommandees: true },
    })
    interventionsRecommandees = rapport?.interventionsRecommandees ?? null
  }
  const motif = extractInterventionMotif(interventionsRecommandees, acceptedDevis?.planningMedical)

  const dateDebut = input.dateIntervention
  const dateFin = new Date(dateDebut.getTime() + 2 * 60 * 60 * 1000) // +2 h par défaut

  const existing = await prisma.agendaEvent.findFirst({
    where: {
      patientId: input.patientId,
      medecinId: medecin.id,
      type: 'rdv',
      notes: { contains: SENTINEL },
    },
  })

  let eventId: string
  if (existing) {
    await prisma.agendaEvent.update({
      where: { id: existing.id },
      data: {
        dateDebut,
        dateFin,
        motif,
        title: input.patientFullName,
        statut: 'confirme',
        lastSyncedFrom: 'app',
        notes: SENTINEL,
      },
    })
    eventId = existing.id
  } else {
    const created = await prisma.agendaEvent.create({
      data: {
        medecinId: medecin.id,
        patientId: input.patientId,
        type: 'rdv',
        title: input.patientFullName,
        motif,
        dateDebut,
        dateFin,
        allDay: false,
        statut: 'confirme',
        lastSyncedFrom: 'app',
        notes: SENTINEL,
      },
    })
    eventId = created.id
  }

  // Synchro Google Calendar (best-effort)
  void googleCalendar.pushEventToGoogle(eventId).catch((err) => {
    logger.warn({ err, eventId }, '[google-calendar] push intervention event failed')
  })
}

async function loadPlanningSejourContext(patientId: string) {
  const patient = await prisma.patient.findUnique({
    where: { id: patientId },
    include: {
      user: { select: { fullName: true, email: true } },
      rapports: { orderBy: { createdAt: 'desc' }, take: 1 },
      devis: {
        where: { statut: { in: ['envoye', 'accepte'] }, deletedAt: null },
        orderBy: { dateCreation: 'desc' },
        take: 1,
      },
    },
  })
  if (!patient) throw new AppError(404, 'PATIENT_NOT_FOUND', 'Patient introuvable.')

  const log = await prisma.logistique.findUnique({ where: { patientId } })
  const rapport = patient.rapports[0] ?? null
  const devis = patient.devis[0] ?? null

  return {
    patient,
    rapport,
    devis,
    log,
    source: {
      fullName: patient.user.fullName,
      dossierNumber: patient.dossierNumber,
      ville: patient.ville,
      pays: patient.pays,
      phone: patient.phone,
      dateNaissance: patient.dateNaissance,
      rapport: rapport
        ? {
            interventionsRecommandees: rapport.interventionsRecommandees,
            nuitsClinique: rapport.nuitsClinique,
            notes: rapport.notes,
          }
        : null,
      devis: devis
        ? {
            numeroDevis: devis.numeroDevis,
            planningMedical: devis.planningMedical,
            notesSejour: devis.notesSejour,
          }
        : null,
      logistique: log
        ? {
            dateArrivee: log.dateArrivee,
            dateDepart: log.dateDepart,
            hebergement: log.hebergement,
            transport: log.transport,
            accompagnateur: log.accompagnateur,
            notesClinique: log.notesClinique,
          }
        : null,
    },
  }
}

export async function getPlanningSejourPatients() {
  /** Patients Confirmés = dossiers avec devis accepté (pas « planning déjà édité »). */
  const patients = await prisma.patient.findMany({
    where: {
      devis: { some: { statut: 'accepte', deletedAt: null } },
    },
    include: {
      user: { select: { fullName: true, email: true } },
      logistique: { select: { dateIntervention: true, dateArrivee: true } },
    },
    orderBy: { updatedAt: 'desc' },
  })

  const rows = await prisma.planningSejour.findMany({
    where: { patientId: { in: patients.map((p) => p.id) } },
  })
  const map = new Map(rows.map((r) => [r.patientId, r]))

  return {
    patients: patients.map((p) => {
      const pl = map.get(p.id)
      return {
        id: p.id,
        dossierNumber: p.dossierNumber,
        status: p.status,
        ville: p.ville,
        pays: p.pays,
        user: p.user,
        logistique: p.logistique
          ? {
              dateIntervention: p.logistique.dateIntervention?.toISOString() ?? null,
              dateArrivee: p.logistique.dateArrivee?.toISOString() ?? null,
            }
          : null,
        planning: pl
          ? {
              id: pl.id,
              moisLabel: pl.moisLabel,
              statut: pl.statut,
              updatedAt: pl.updatedAt.toISOString(),
              hasContent: Boolean(pl.content?.trim()),
            }
          : null,
      }
    }),
  }
}

export async function getPlanningSejourDetail(patientId: string) {
  const ctx = await loadPlanningSejourContext(patientId)
  const row = await prisma.planningSejour.findUnique({ where: { patientId } })
  const moisDefault = moisLabelFromDate(ctx.log?.dateArrivee ?? null)

  return {
    patient: {
      id: ctx.patient.id,
      dossierNumber: ctx.patient.dossierNumber,
      status: ctx.patient.status,
      ville: ctx.patient.ville,
      pays: ctx.patient.pays,
      user: ctx.patient.user,
    },
    planning: row
      ? {
          id: row.id,
          content: row.content,
          moisLabel: row.moisLabel ?? moisDefault,
          statut: row.statut,
          updatedAt: row.updatedAt.toISOString(),
        }
      : null,
    moisLabelDefault: moisDefault,
    logistique: ctx.log
      ? {
          dateArrivee: formatLogistiqueDateTimeForApi(ctx.log.dateArrivee),
          dateDepart: formatLogistiqueDateTimeForApi(ctx.log.dateDepart),
          hebergement: ctx.log.hebergement ?? null,
          transport: ctx.log.transport ?? null,
          accompagnateur: ctx.log.accompagnateur ?? null,
        }
      : null,
  }
}

export async function generatePlanningSejour(gestionnaireId: string, patientId: string) {
  const ctx = await loadPlanningSejourContext(patientId)
  if (!PLANNING_SEJOUR_STATUSES.includes(ctx.patient.status as (typeof PLANNING_SEJOUR_STATUSES)[number])) {
    throw new AppError(400, 'PATIENT_STATUS', 'Le planning séjour est disponible après acceptation du devis.')
  }

  const moisLabel = moisLabelFromDate(ctx.log?.dateArrivee ?? null)
  const content = buildPlanningSejourHtml({ ...ctx.source, moisLabel })

  const row = await prisma.planningSejour.upsert({
    where: { patientId },
    update: { content, moisLabel, statut: 'brouillon' },
    create: { patientId, content, moisLabel, statut: 'brouillon' },
  })

  await prisma.auditLog.create({
    data: {
      actorId: gestionnaireId,
      actorRole: 'gestionnaire',
      action: 'create',
      entity: 'planning_sejour',
      entityId: row.id,
      after: { patientId, moisLabel } as never,
    },
  })

  return {
    planning: {
      id: row.id,
      content: row.content,
      moisLabel: row.moisLabel,
      statut: row.statut,
      updatedAt: row.updatedAt.toISOString(),
    },
  }
}

export async function upsertPlanningSejour(
  gestionnaireId: string,
  patientId: string,
  input: PlanningSejourInput
) {
  const ctx = await loadPlanningSejourContext(patientId)
  if (!PLANNING_SEJOUR_STATUSES.includes(ctx.patient.status as (typeof PLANNING_SEJOUR_STATUSES)[number])) {
    throw new AppError(400, 'PATIENT_STATUS', 'Le planning séjour est disponible après acceptation du devis.')
  }

  const existing = await prisma.planningSejour.findUnique({ where: { patientId } })
  const moisLabel =
    input.moisLabel !== undefined && input.moisLabel !== null
      ? input.moisLabel
      : (existing?.moisLabel ?? moisLabelFromDate(ctx.log?.dateArrivee ?? null))

  const row = await prisma.planningSejour.upsert({
    where: { patientId },
    update: {
      ...(input.content !== undefined ? { content: input.content } : {}),
      moisLabel,
      ...(input.statut ? { statut: input.statut } : {}),
    },
    create: {
      patientId,
      content: input.content ?? '',
      moisLabel,
      statut: input.statut ?? 'brouillon',
    },
  })

  await prisma.auditLog.create({
    data: {
      actorId: gestionnaireId,
      actorRole: 'gestionnaire',
      action: 'update',
      entity: 'planning_sejour',
      entityId: row.id,
      after: { patientId, statut: row.statut } as never,
    },
  })

  // Publier vers la patiente quand le planning passe en finalisé
  const justFinalised = row.statut === 'finalise' && existing?.statut !== 'finalise'
  if (justFinalised) {
    await createUserNotification({
      userId: ctx.patient.userId,
      type: 'success',
      titre: 'Votre planning de séjour est prêt',
      message: 'Consultez le détail de votre séjour (itinéraire, hébergement, dates).',
      lienAction: '/patient/planning-sejour',
      kind: 'system',
    }).catch(() => undefined)
  }

  return {
    planning: {
      id: row.id,
      content: row.content,
      moisLabel: row.moisLabel,
      statut: row.statut,
      updatedAt: row.updatedAt.toISOString(),
    },
  }
}

/** Envoie le planning finalisé dans le chat (PDF) et prépare le lien WhatsApp. */
export async function sendPlanningSejour(
  gestionnaireId: string,
  patientId: string,
  input: { html: string; message?: string },
) {
  const html = input.html.trim()
  if (!html) throw new AppError(400, 'EMPTY_PLANNING', 'Le planning est vide.')

  const patient = await prisma.patient.findUnique({
    where: { id: patientId },
    include: { user: { select: { id: true, fullName: true } } },
  })
  if (!patient) throw new AppError(404, 'PATIENT_NOT_FOUND', 'Patient introuvable.')

  const planning = await prisma.planningSejour.findUnique({ where: { patientId } })
  if (!planning || planning.statut !== 'finalise') {
    throw new AppError(400, 'PLANNING_NOT_FINAL', 'Finalisez le planning avant de l’envoyer à la patiente.')
  }

  const log = await prisma.logistique.findUnique({ where: { patientId } })
  const pdfBuffer = await renderHtmlToPdf(html)
  await mkdir(UPLOADS_DIR, { recursive: true })
  const filename = planningPdfFileName(patientId)
  await persistUploadBytes(planningPdfDiskPath(patientId), pdfBuffer)

  const baseUrl = (process.env.API_BASE_URL ?? 'http://localhost:4000').replace(/\/$/, '')
  const pieceJointeUrl = `${baseUrl}/uploads/${filename}`
  const pieceJointeNom = `Planning séjour — ${patient.user.fullName}.pdf`
  const dateArrivee = log?.dateArrivee?.toISOString() ?? null

  const chatText = input.message?.trim()
    || buildPlanningAccompagnementMessage({
      patientFullName: patient.user.fullName,
      dateArrivee,
      transport: log?.transport ?? null,
    })

  await prisma.message.create({
    data: {
      patientId,
      expediteurId: gestionnaireId,
      expediteurRole: 'gestionnaire',
      contenu: chatText,
      pieceJointeUrl,
      pieceJointeNom,
      lu: false,
    },
  })

  await createUserNotification({
    userId: patient.user.id,
    type: 'success',
    titre: 'Votre planning de séjour',
    message: 'Votre planning médical détaillé est disponible dans le chat.',
    lienAction: '/patient/chat',
    kind: 'chat',
  }).catch(() => undefined)

  const pdfUrl = publicPlanningPdfUrl(patientId)
  const waText = chatText.includes(pdfUrl)
    ? chatText
    : `${chatText}\n\nConsulter votre planning :\n${pdfUrl}`
  const phoneDigits = toWhatsAppDigits(patient.phone)
  const whatsappUrl = phoneDigits ? buildWhatsAppClickToChatUrl(phoneDigits, waText) : null

  await prisma.auditLog.create({
    data: {
      actorId: gestionnaireId,
      actorRole: 'gestionnaire',
      action: 'create',
      entity: 'planning_sejour',
      entityId: planning.id,
      after: { patientId, channel: 'chat' } as never,
    },
  }).catch(() => undefined)

  return { ok: true as const, whatsappUrl, hasPhone: Boolean(whatsappUrl), pdfUrl }
}

export async function deletePlanningSejour(gestionnaireId: string, patientId: string) {
  const patient = await prisma.patient.findUnique({ where: { id: patientId } })
  if (!patient) throw new AppError(404, 'PATIENT_NOT_FOUND', 'Patient introuvable.')

  const existing = await prisma.planningSejour.findUnique({ where: { patientId } })
  if (!existing) {
    throw new AppError(404, 'PLANNING_NOT_FOUND', 'Aucun planning séjour enregistré pour cette patiente.')
  }

  await prisma.planningSejour.delete({ where: { patientId } })

  await prisma.auditLog.create({
    data: {
      actorId: gestionnaireId,
      actorRole: 'gestionnaire',
      action: 'delete',
      entity: 'planning_sejour',
      entityId: existing.id,
      before: { patientId, moisLabel: existing.moisLabel, statut: existing.statut } as never,
    },
  })

  return { ok: true as const }
}

export async function getCommunicationTemplates() {
  const map = await getTemplateMap()
  return { templates: TEMPLATE_KEYS.map((key) => map[key]) }
}

export async function updateCommunicationTemplate(userId: string, key: TemplateKey, input: UpdateTemplateInput) {
  if (!TEMPLATE_KEYS.includes(key)) {
    throw new AppError(400, 'INVALID_TEMPLATE', 'Template inconnu.')
  }
  const user = await prisma.user.findUnique({ where: { id: userId }, select: { fullName: true } })
  await prisma.auditLog.create({
    data: {
      actorId: userId,
      actorRole: 'gestionnaire',
      action: 'update',
      entity: 'communication_template',
      entityId: key,
      after: {
        key,
        title: DEFAULT_TEMPLATES[key].title,
        content: input.content,
        channel: input.channel,
        active: input.active,
        updatedBy: user?.fullName ?? 'Gestionnaire',
      } as never,
    },
  })
  return { ok: true as const }
}

export async function resetCommunicationTemplate(userId: string, key: TemplateKey) {
  const user = await prisma.user.findUnique({ where: { id: userId }, select: { fullName: true } })
  await prisma.auditLog.create({
    data: {
      actorId: userId,
      actorRole: 'gestionnaire',
      action: 'update',
      entity: 'communication_template',
      entityId: key,
      after: {
        ...DEFAULT_TEMPLATES[key],
        updatedBy: user?.fullName ?? 'Gestionnaire',
      } as never,
    },
  })
  return { ok: true as const }
}

/** Statut devis « principal » d’un patient (même règle que la page Gestion des devis). */
function primaryDevisStatutOf(
  devis: Array<{ statut: string }>,
): 'brouillon' | 'envoye' | 'accepte' | 'refuse' | 'remplace' | null {
  if (!devis.length) return null
  if (devis.some((d) => d.statut === 'accepte')) return 'accepte'
  if (devis.some((d) => d.statut === 'envoye')) return 'envoye'
  if (devis.some((d) => d.statut === 'brouillon')) return 'brouillon'
  if (devis.some((d) => d.statut === 'refuse')) return 'refuse'
  if (devis.some((d) => d.statut === 'remplace')) return 'remplace'
  return null
}

/** Même périmètre que la page Gestion des devis (hors abstention / hors prospect). */
const ANALYTICS_DEVIS_STATUSES = [
  'rapport_genere',
  'rapport_modifie',
  'devis_preparation',
  'devis_envoye',
  'devis_accepte',
  'date_reservee',
  'logistique',
  'intervention',
  'post_op',
  'suivi_termine',
] as const

/**
 * Entonnoir en patients uniques (1 patient = 1 au plus à chaque étape).
 * Périmètre = dossiers actifs hors abstention.
 */
async function buildPatientFunnel(): Promise<Array<{ step: string; count: number }>> {
  const activeWhere = { status: { not: 'abstention' as const } }
  const [patients, formulaires, devis, rdv, interventions] = await Promise.all([
    prisma.patient.count({ where: activeWhere }),
    prisma.patient.count({
      where: { ...activeWhere, formulaires: { some: { status: 'submitted' } } },
    }),
    prisma.patient.count({
      where: {
        status: { in: [...ANALYTICS_DEVIS_STATUSES] },
        devis: {
          some: { deletedAt: null, statut: { in: ['envoye', 'accepte', 'refuse'] } },
        },
      },
    }),
    prisma.patient.count({
      where: {
        ...activeWhere,
        agendaEvents: {
          some: { type: 'rdv', OR: [{ statut: null }, { statut: { not: 'annule' } }] },
        },
      },
    }),
    prisma.patient.count({
      where: { status: { in: ['intervention', 'post_op', 'suivi_termine'] } },
    }),
  ])
  return [
    { step: 'Patients actifs', count: patients },
    { step: 'Formulaires', count: formulaires },
    { step: 'Devis traités', count: devis },
    { step: 'RDV', count: rdv },
    { step: 'Interventions', count: interventions },
  ]
}

export async function getAnalytics() {
  const now = new Date()
  // Évolution devis : depuis septembre (année en cours, ou septembre N-1 si avant sept.).
  const septYear = now.getMonth() >= 8 ? now.getFullYear() : now.getFullYear() - 1
  const monthStart = new Date(septYear, 8, 1) // 1er septembre

  const [
    statusRows,
    devisRows,
    patientsWithDevis,
    abstentionCount,
    sourceRows,
    formulairesRemplis,
    devisEnvoyes,
  ] = await Promise.all([
    prisma.patient.groupBy({
      by: ['status'],
      _count: { _all: true },
    }),
    prisma.devis.findMany({
      where: { deletedAt: null, dateCreation: { gte: monthStart } },
      select: { statut: true, dateCreation: true },
    }),
    // Même base que Gestion des devis (espace Patients = creePar patiente)
    prisma.patient.findMany({
      where: {
        creePar: 'patiente',
        status: { in: [...ANALYTICS_DEVIS_STATUSES] },
      },
      select: {
        devis: {
          where: { deletedAt: null },
          select: { statut: true },
        },
      },
    }),
    // Abstention : même filtre que getPatients({ status: 'abstention' }) sur devis
    prisma.patient.count({
      where: { creePar: 'patiente', status: 'abstention' },
    }),
    // Profil formulaire (dernier soumis) — sources, âge, sexe, interventions, pays.
    prisma.formulaire.findMany({
      where: { status: 'submitted' },
      orderBy: { submittedAt: 'desc' },
      select: {
        patientId: true,
        payload: true,
        patient: {
          select: {
            status: true,
            creePar: true,
            dateNaissance: true,
            pays: true,
          },
        },
      },
    }),
    // Patients uniques ayant soumis le formulaire (espace Patients)
    prisma.patient.count({
      where: {
        creePar: 'patiente',
        formulaires: { some: { status: 'submitted' } },
      },
    }),
    // Devis effectivement envoyés (envoyés / acceptés / refusés), hors brouillon
    prisma.devis.count({
      where: {
        deletedAt: null,
        statut: { in: ['envoye', 'accepte', 'refuse'] },
        patient: { creePar: 'patiente' },
      },
    }),
  ])

  const statusDistribution = statusRows
    .map((s) => ({
    status: s.status,
    count: s._count._all,
  }))
    .sort((a, b) => b.count - a.count)

  const monthlyDevis: Array<{ key: string; mois: string; total: number; envoye: number; accepte: number }> = []
  const monthsFromSept =
    (now.getFullYear() - septYear) * 12 + (now.getMonth() - 8) + 1
  for (let i = 0; i < monthsFromSept; i += 1) {
    const d = new Date(septYear, 8 + i, 1)
    const key = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}`
    const mois = d.toLocaleDateString('fr-FR', { month: 'short' })
    const rows = devisRows.filter((r) => {
      const y = r.dateCreation.getFullYear()
      const m = r.dateCreation.getMonth() + 1
      return `${y}-${String(m).padStart(2, '0')}` === key
    })
    // « Traités » = envoyé / accepté / refusé (hors brouillon / remplacé)
    const traites = rows.filter((r) =>
      r.statut === 'envoye' || r.statut === 'accepte' || r.statut === 'refuse',
    )
    monthlyDevis.push({
      key,
      mois,
      total: traites.length,
      envoye: traites.filter((r) => r.statut === 'envoye').length,
      accepte: traites.filter((r) => r.statut === 'accepte').length,
    })
  }

  // KPI identiques à Gestion des devis (filtre creePar=patiente + primaryDevisStatut).
  let nonTraiter = 0
  let traiter = 0 // devis envoyé
  let accepte = 0
  for (const p of patientsWithDevis) {
    const primary = primaryDevisStatutOf(p.devis)
    if (primary === 'envoye') traiter += 1
    else if (primary === 'accepte') accepte += 1
    else nonTraiter += 1 // null / brouillon / refuse / remplace
  }

  const devisBase = nonTraiter + traiter + accepte // = Total page devis
  const totalBase = devisBase + abstentionCount

  const nonTraiterRate = devisBase > 0 ? Math.round((nonTraiter / devisBase) * 100) : 0
  const treatedRate = devisBase > 0 ? Math.round((traiter / devisBase) * 100) : 0
  const abstentionRate = totalBase > 0 ? Math.round((abstentionCount / totalBase) * 100) : 0

  const devisBuckets = [
    { key: 'non_traiter', label: 'Non traités', count: nonTraiter },
    { key: 'traiter', label: 'Traités', count: traiter },
    { key: 'accepte', label: 'Acceptés', count: accepte },
    { key: 'abstention', label: 'Abstention', count: abstentionCount },
  ]

  const sourceCounts = new Map<string, number>()
  const ageCounts = new Map<string, number>()
  const sexeCounts = new Map<string, number>()
  const interventionCounts = new Map<string, number>()
  const paysCounts = new Map<string, number>()
  const profileSeenPatients = new Set<string>()

  const ageBracketOf = (birth: Date, ref: Date): string => {
    let age = ref.getFullYear() - birth.getFullYear()
    const m = ref.getMonth() - birth.getMonth()
    if (m < 0 || (m === 0 && ref.getDate() < birth.getDate())) age -= 1
    if (age < 0 || age > 120) return 'non_renseigne'
    if (age < 25) return '<25'
    if (age < 35) return '25-34'
    if (age < 45) return '35-44'
    if (age < 55) return '45-54'
    return '55+'
  }

  const parseBirthDate = (raw: unknown, fallback: Date | null): Date | null => {
    if (fallback) return fallback
    if (typeof raw !== 'string' || !raw.trim()) return null
    const m = raw.trim().match(/^(\d{4})-(\d{2})-(\d{2})/)
    if (!m) return null
    const d = new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3]))
    return Number.isNaN(d.getTime()) ? null : d
  }

  const bump = (map: Map<string, number>, key: string) => {
    map.set(key, (map.get(key) ?? 0) + 1)
  }

  for (const form of sourceRows) {
    if (profileSeenPatients.has(form.patientId)) continue
    if (form.patient.status === 'abstention') continue
    if (form.patient.creePar !== 'patiente') continue
    profileSeenPatients.add(form.patientId)

    const payload = (form.payload && typeof form.payload === 'object')
      ? (form.payload as Record<string, unknown>)
      : null

    const sourceRaw = typeof payload?.sourceContact === 'string'
      ? payload.sourceContact.trim().toLowerCase()
      : ''
    bump(sourceCounts, sourceRaw || 'non_renseigne')

    const birth = parseBirthDate(payload?.dateNaissance, form.patient.dateNaissance)
    bump(ageCounts, birth ? ageBracketOf(birth, now) : 'non_renseigne')

    const sexeRaw = typeof payload?.sexe === 'string' ? payload.sexe.trim().toLowerCase() : ''
    bump(
      sexeCounts,
      sexeRaw === 'femme' || sexeRaw === 'homme' ? sexeRaw : 'non_renseigne',
    )

    const interventions = Array.isArray(payload?.typeIntervention)
      ? payload.typeIntervention.filter((x): x is string => typeof x === 'string' && x.trim().length > 0)
      : []
    if (interventions.length === 0) {
      bump(interventionCounts, 'non_renseigne')
    } else {
      const uniq = new Set(interventions.map((x) => x.trim()))
      for (const label of uniq) bump(interventionCounts, label)
    }

    const paysRaw = typeof form.patient.pays === 'string' ? form.patient.pays.trim() : ''
    // Clé normalisée (casse) pour fusionner « France » / « france »
    bump(paysCounts, paysRaw ? paysRaw.toLocaleLowerCase('fr-FR') : 'non_renseigne')
  }

  const toSortedDist = (map: Map<string, number>) =>
    [...map.entries()]
      .map(([key, count]) => ({ key, count }))
      .sort((a, b) => {
        if (a.key === 'non_renseigne') return 1
        if (b.key === 'non_renseigne') return -1
        return b.count - a.count || a.key.localeCompare(b.key, 'fr')
      })

  const AGE_ORDER = ['<25', '25-34', '35-44', '45-54', '55+', 'non_renseigne']
  const ageDistribution = toSortedDist(ageCounts).sort(
    (a, b) => AGE_ORDER.indexOf(a.key) - AGE_ORDER.indexOf(b.key),
  )
  const sexeDistribution = toSortedDist(sexeCounts).sort((a, b) => {
    const order = ['femme', 'homme', 'non_renseigne']
    return order.indexOf(a.key) - order.indexOf(b.key)
  })
  const sourceDistribution = [...sourceCounts.entries()]
    .map(([source, count]) => ({ source, count }))
    .sort((a, b) => b.count - a.count)
  const interventionDistribution = toSortedDist(interventionCounts)
  const paysDistribution = toSortedDist(paysCounts)

  return {
    funnel: [],
    statusDistribution,
    devisBuckets,
    monthlyDevis,
    monthlyPatients: [], // courbe retirée — champ conservé pour compat API
    sourceDistribution,
    ageDistribution,
    sexeDistribution,
    interventionDistribution,
    paysDistribution,
    kpis: {
      formulairesRemplis,
      devisEnvoyes,
      nonTraiterRate,
      nonTraiterCount: nonTraiter,
      nonTraiterBase: devisBase,
      treatedRate,
      treatedCount: traiter,
      treatedBase: devisBase,
      abstentionRate,
      abstentionCount,
      abstentionBase: totalBase,
    },
  }
}

export async function listUsers(input?: {
  search?: string
  role?: 'patient' | 'medecin' | 'gestionnaire'
  page?: number
  pageSize?: number
}) {
  const search = input?.search?.trim()
  const role = input?.role
  const page = Math.max(1, input?.page ?? 1)
  const pageSize = Math.min(50, Math.max(5, input?.pageSize ?? 12))

  const baseWhere = {
    ...(role ? { role } : {}),
  }

  const [usersRaw, totalAll, totalPatients, totalMedecins, totalGestionnaires] = await Promise.all([
    prisma.user.findMany({
      where: baseWhere,
      include: {
        patient: {
          select: {
            id: true,
            dossierNumber: true,
            phone: true,
            status: true,
            ville: true,
            pays: true,
            createdAt: true,
          },
        },
      },
      orderBy: { createdAt: 'desc' },
    }),
    prisma.user.count(),
    prisma.user.count({ where: { role: 'patient' } }),
    prisma.user.count({ where: { role: 'medecin' } }),
    prisma.user.count({ where: { role: 'gestionnaire' } }),
  ])

  const q = search?.toLowerCase() ?? ''
  const filtered = !q
    ? usersRaw
    : usersRaw.filter((u) => {
        const name = u.fullName?.toLowerCase() ?? ''
        const email = u.email?.toLowerCase() ?? ''
        const dossier = u.patient?.dossierNumber?.toLowerCase() ?? ''
        return name.includes(q) || email.includes(q) || dossier.includes(q)
      })

  const total = filtered.length
  const users = filtered.slice((page - 1) * pageSize, page * pageSize)

  return {
    users: users.map((u) => ({
      id: u.id,
      fullName: u.fullName,
      email: u.email,
      role: u.role,
      createdAt: u.createdAt.toISOString(),
      patient: u.patient
        ? {
            id: u.patient.id,
            dossierNumber: u.patient.dossierNumber,
            phone: u.patient.phone,
            status: u.patient.status,
            ville: u.patient.ville,
            pays: u.patient.pays,
            createdAt: u.patient.createdAt.toISOString(),
          }
        : null,
    })),
    pagination: {
      page,
      pageSize,
      total,
      totalPages: Math.max(1, Math.ceil(total / pageSize)),
    },
    stats: {
      all: totalAll,
      patients: totalPatients,
      medecins: totalMedecins,
      gestionnaires: totalGestionnaires,
    },
  }
}

export async function createUserByGestionnaire(actorId: string, input: CreateUserByGestionnaireInput) {
  const emailNorm = normalizeEmail(input.email)
  const existing = await prisma.user.findUnique({
    where: { emailBlind: blindIndex(emailNorm) },
    select: { id: true },
  })
  if (existing) throw new AppError(409, 'EMAIL_TAKEN', 'Un compte existe déjà avec cet email.')

  const passwordHash = await bcrypt.hash(input.password, 12)
  const user = await prisma.user.create({
    data: {
      fullName: input.fullName,
      email: emailNorm,
      emailBlind: blindIndex(emailNorm),
      passwordHash,
      role: input.role,
    },
  })

  let patient = null as null | { id: string; dossierNumber: string }
  if (input.role === 'patient') {
    let dossierNumber = await generateNextMcReference(prisma)
    for (let i = 0; i < 6; i += 1) {
      try {
        patient = await prisma.patient.create({
          data: {
            userId: user.id,
            dossierNumber,
            phone: input.phone ?? null,
            dateNaissance: input.dateNaissance ? new Date(input.dateNaissance) : null,
            nationalite: input.nationalite ?? null,
            ville: input.ville ?? null,
            pays: input.pays ?? null,
            sourceContact: input.sourceContact ?? 'direct',
          },
          select: { id: true, dossierNumber: true },
        })
        break
      } catch (e: unknown) {
        const err = e as { code?: string }
        if (err?.code === 'P2002') {
          dossierNumber = await generateNextMcReference(prisma)
          continue
        }
        throw e
      }
    }
    if (!patient) throw new AppError(500, 'DOSSIER_NUMBER_FAILED', 'Impossible de générer le dossier patient.')

    await notifyGestionnaires({
      type: 'info',
      titre: 'Nouveau patient créé',
      message: `${user.fullName} (${patient.dossierNumber}) a été ajouté au CRM.`,
      lienAction: '/gestionnaire/patients',
    })

    // Si un formulaire médical a été fourni, le créer et marquer le dossier comme complet
    if (input.formulairePayload) {
      await prisma.formulaire.create({
        data: {
          patientId: patient.id,
          status: 'submitted',
          submittedAt: new Date(),
          payload: input.formulairePayload as never,
        },
      })
      await prisma.patient.update({
        where: { id: patient.id },
        data: { status: 'formulaire_complete' },
      })
      await notifyMedecinsFormulaire({
        type: 'info',
        titre: 'Formulaire patient soumis',
        message: `${user.fullName} (${patient.dossierNumber}) a un formulaire médical prêt à traiter.`,
        lienAction: '/medecin/patients',
      })
    }
  }

  await prisma.auditLog.create({
    data: {
      actorId,
      actorRole: 'gestionnaire',
      action: 'create',
      entity: 'user',
      entityId: user.id,
      after: {
        role: user.role,
        email: user.email,
        fullName: user.fullName,
        dossierNumber: patient?.dossierNumber ?? null,
      } as never,
    },
  })

  return {
    user: {
      id: user.id,
      fullName: user.fullName,
      email: user.email,
      role: user.role,
      dossierNumber: patient?.dossierNumber ?? null,
    },
  }
}

export async function updateUserByGestionnaire(actorId: string, userId: string, input: UpdateUserByGestionnaireInput) {
  const existing = await prisma.user.findUnique({
    where: { id: userId },
    select: { id: true, fullName: true, email: true, role: true },
  })
  if (!existing) throw new AppError(404, 'USER_NOT_FOUND', 'Compte introuvable.')
  if (existing.id === actorId) {
    throw new AppError(400, 'SELF_UPDATE_FORBIDDEN', 'Utilisez votre espace profil pour modifier votre propre compte.')
  }

  if (input.email && input.email.toLowerCase() !== existing.email.toLowerCase()) {
    const emailTaken = await prisma.user.findUnique({
      where: { emailBlind: blindIndex(normalizeEmail(input.email)) },
      select: { id: true },
    })
    if (emailTaken) throw new AppError(409, 'EMAIL_TAKEN', 'Un compte existe déjà avec cet email.')
  }

  const data: { fullName?: string; email?: string; emailBlind?: string; passwordHash?: string } = {}
  if (input.fullName) data.fullName = input.fullName.trim()
  if (input.email) {
    const emailNorm = normalizeEmail(input.email)
    data.email = emailNorm
    data.emailBlind = blindIndex(emailNorm)
  }
  if (input.password) data.passwordHash = await bcrypt.hash(input.password, 12)

  const updated = await prisma.user.update({
    where: { id: userId },
    data,
    select: { id: true, fullName: true, email: true, role: true },
  })

  await prisma.auditLog.create({
    data: {
      actorId,
      actorRole: 'gestionnaire',
      action: 'update',
      entity: 'user',
      entityId: updated.id,
      before: { fullName: existing.fullName, email: existing.email, role: existing.role } as never,
      after: { fullName: updated.fullName, email: updated.email, role: updated.role } as never,
    },
  })

  return { user: updated }
}

export async function deleteUserByGestionnaire(actorId: string, userId: string) {
  const existing = await prisma.user.findUnique({
    where: { id: userId },
    include: { patient: { select: { dossierNumber: true } } },
  })
  if (!existing) throw new AppError(404, 'USER_NOT_FOUND', 'Compte introuvable.')
  if (existing.id === actorId) {
    throw new AppError(400, 'SELF_DELETE_FORBIDDEN', 'Vous ne pouvez pas supprimer votre propre compte.')
  }

  if (existing.role === 'gestionnaire') {
    const totalGestionnaires = await prisma.user.count({ where: { role: 'gestionnaire' } })
    if (totalGestionnaires <= 1) {
      throw new AppError(400, 'LAST_GESTIONNAIRE', 'Impossible de supprimer le dernier compte gestionnaire.')
    }
  }

  if (existing.role === 'medecin') {
    const totalMedecins = await prisma.user.count({ where: { role: 'medecin' } })
    if (totalMedecins <= 1) {
      throw new AppError(400, 'LAST_MEDECIN', 'Impossible de supprimer le dernier compte médecin.')
    }
  }

  await prisma.user.delete({ where: { id: userId } })

  await prisma.auditLog.create({
    data: {
      actorId,
      actorRole: 'gestionnaire',
      action: 'delete',
      entity: 'user',
      entityId: userId,
      before: {
        fullName: existing.fullName,
        email: existing.email,
        role: existing.role,
        dossierNumber: existing.patient?.dossierNumber ?? null,
      } as never,
    },
  })

  return { deleted: true as const }
}

async function resolveMedecinId(inputMedecinId?: string) {
  if (inputMedecinId) {
    const med = await prisma.user.findFirst({
      where: { id: inputMedecinId, role: 'medecin' },
      select: { id: true },
    })
    if (!med) throw new AppError(404, 'MEDECIN_NOT_FOUND', 'Médecin introuvable.')
    return med.id
  }
  const first = await prisma.user.findFirst({
    where: { role: 'medecin' },
    select: { id: true },
    orderBy: { createdAt: 'asc' },
  })
  if (!first) throw new AppError(404, 'MEDECIN_NOT_FOUND', 'Aucun médecin disponible.')
  return first.id
}

export async function getAgendaForGestionnaire(from?: string, to?: string, medecinId?: string) {
  const targetMedecinId = await resolveMedecinId(medecinId)
  const events = await prisma.agendaEvent.findMany({
    where: {
      medecinId: targetMedecinId,
      ...(from || to
        ? {
            dateDebut: {
              ...(from ? { gte: new Date(from) } : {}),
              ...(to ? { lte: new Date(to) } : {}),
            },
          }
        : {}),
    },
    orderBy: { dateDebut: 'asc' },
    include: {
      medecin: { select: { fullName: true } },
      patient: { include: { user: { select: { fullName: true } } } },
    },
  })

  const rdvs = events
    .filter((e) => e.type === 'rdv')
    .map((e) => {
      const debut = formatAgendaSlot(e.dateDebut)
      const fin = formatAgendaSlot(e.dateFin)
      return {
      id: e.id,
        date: debut.date,
        heure: debut.heure,
        heureFin: fin.heure,
      type: e.title ?? 'RDV',
      motif: e.motif ?? null,
      statut: e.statut ?? 'planifie',
      patient: e.patient
        ? { id: e.patient.id, dossierNumber: e.patient.dossierNumber, user: { fullName: e.patient.user.fullName } }
        : null,
      }
    })

  return { medecinId: targetMedecinId, events, rdvs }
}

export async function createAgendaEventByGestionnaire(actorId: string, input: CreateAgendaEventInput, medecinId?: string) {
  const targetMedecinId = await resolveMedecinId(medecinId)
  const event = await prisma.agendaEvent.create({
    data: {
      medecinId: targetMedecinId,
      type: input.type,
      title: input.title,
      motif: input.motif,
      dateDebut: new Date(input.dateDebut),
      dateFin: new Date(input.dateFin),
      allDay: input.allDay ?? false,
      patientId: input.patientId,
      statut: input.statut ?? 'planifie',
      notes: input.notes,
    },
  })
  await prisma.auditLog.create({
    data: {
      actorId,
      actorRole: 'gestionnaire',
      action: 'create',
      entity: 'agenda_event',
      entityId: event.id,
      after: event as never,
    },
  })
  void googleCalendar.pushEventToGoogle(event.id)
  return { event }
}

export async function updateAgendaEventByGestionnaire(actorId: string, eventId: string, input: UpdateAgendaEventInput) {
  const existing = await prisma.agendaEvent.findUnique({ where: { id: eventId } })
  if (!existing) throw new AppError(404, 'EVENT_NOT_FOUND', 'Événement introuvable.')

  const event = await prisma.agendaEvent.update({
    where: { id: eventId },
    data: {
      ...(input.type !== undefined && { type: input.type }),
      ...(input.title !== undefined && { title: input.title }),
      ...(input.motif !== undefined && { motif: input.motif }),
      ...(input.dateDebut !== undefined && { dateDebut: new Date(input.dateDebut) }),
      ...(input.dateFin !== undefined && { dateFin: new Date(input.dateFin) }),
      ...(input.allDay !== undefined && { allDay: input.allDay }),
      ...(input.statut !== undefined && { statut: input.statut }),
      ...(input.notes !== undefined && { notes: input.notes }),
    },
  })
  await prisma.auditLog.create({
    data: {
      actorId,
      actorRole: 'gestionnaire',
      action: 'update',
      entity: 'agenda_event',
      entityId: event.id,
      before: existing as never,
      after: event as never,
    },
  })
  void googleCalendar.pushEventToGoogle(event.id)
  return { event }
}

export async function deleteAgendaEventByGestionnaire(actorId: string, eventId: string) {
  const existing = await prisma.agendaEvent.findUnique({ where: { id: eventId } })
  if (!existing) throw new AppError(404, 'EVENT_NOT_FOUND', 'Événement introuvable.')
  void googleCalendar.deleteEventFromGoogle(existing.medecinId, existing.googleEventId)
  await prisma.agendaEvent.delete({ where: { id: eventId } })
  await prisma.auditLog.create({
    data: {
      actorId,
      actorRole: 'gestionnaire',
      action: 'delete',
      entity: 'agenda_event',
      entityId: eventId,
      before: existing as never,
    },
  })
  return { deleted: true as const }
}

export async function listNotifications(userId: string) {
  const rows = await prisma.notification.findMany({
    where: { userId },
    orderBy: { createdAt: 'desc' },
    take: 200,
  })
  return {
    notifications: rows.map((n) => ({
      id: n.id,
      userId: n.userId,
      titre: n.titre,
      message: n.message,
      type: n.type,
      lu: n.lu,
      dateCreation: n.createdAt.toISOString(),
      lienAction: n.lienAction,
    })),
  }
}

export async function markNotificationRead(userId: string, notificationId: string) {
  const n = await prisma.notification.findFirst({
    where: { id: notificationId, userId },
  })
  if (!n) throw new AppError(404, 'NOTIF_NOT_FOUND', 'Notification introuvable.')
  await prisma.notification.update({
    where: { id: notificationId },
    data: { lu: true },
  })
  return { ok: true as const }
}

export async function markAllNotificationsRead(userId: string) {
  await prisma.notification.updateMany({
    where: { userId, lu: false },
    data: { lu: true },
  })
  return { ok: true as const }
}

const AUDIT_ENTITIES = ['devis', 'patient', 'message'] as const

function auditMetaString(data: unknown, key: string): string | null {
  if (!data || typeof data !== 'object') return null
  const v = (data as Record<string, unknown>)[key]
  return typeof v === 'string' && v.trim() ? v.trim() : null
}

export async function listAuditLogs(input?: {
  entity?: string
  action?: string
  limit?: number
}) {
  const limit = Math.min(Math.max(input?.limit ?? 80, 1), 200)
  const entity = input?.entity?.trim()
  const action = input?.action?.trim()

  // Exclure les autosaves de lettre EN BASE : sinon les ~4000 updates noient
  // les vraies actions (status_change / delete) hors de la fenêtre take.
  const logs = await prisma.auditLog.findMany({
    where: {
      entity: entity && AUDIT_ENTITIES.includes(entity as (typeof AUDIT_ENTITIES)[number])
        ? entity
        : { in: [...AUDIT_ENTITIES] },
      ...(action
        ? { action: action as 'create' | 'update' | 'delete' | 'status_change' }
        : {}),
      NOT: {
        AND: [
          { entity: 'devis' },
          { action: 'update' },
          { after: { path: ['customContentSaved'], equals: true } },
        ],
      },
    },
    orderBy: { createdAt: 'desc' },
    take: limit,
  })

  const actorIds = [...new Set(logs.map((l) => l.actorId))]
  const actors = actorIds.length
    ? await prisma.user.findMany({
        where: { id: { in: actorIds } },
        select: { id: true, fullName: true, role: true },
      })
    : []
  const actorMap = new Map(actors.map((a) => [a.id, a]))

  const devisIds = [...new Set(logs.filter((l) => l.entity === 'devis').map((l) => l.entityId))]
  const patientIdsFromLogs = [
    ...new Set(
      logs.flatMap((l) => {
        if (l.entity === 'patient') return [l.entityId]
        const fromAfter = auditMetaString(l.after, 'patientId')
        const fromBefore = auditMetaString(l.before, 'patientId')
        return [fromAfter, fromBefore].filter((id): id is string => Boolean(id))
      }),
    ),
  ]

  const [devisRows, patientRows] = await Promise.all([
    devisIds.length
      ? prisma.devis.findMany({
          where: { id: { in: devisIds } },
          select: {
            id: true,
            numeroDevis: true,
            version: true,
            patient: {
              select: {
                id: true,
                dossierNumber: true,
                user: { select: { fullName: true } },
              },
            },
          },
        })
      : Promise.resolve([]),
    patientIdsFromLogs.length
      ? prisma.patient.findMany({
          where: { id: { in: patientIdsFromLogs } },
          select: {
            id: true,
            dossierNumber: true,
            user: { select: { fullName: true } },
          },
        })
      : Promise.resolve([]),
  ])

  const devisMap = new Map(devisRows.map((d) => [d.id, d]))
  const patientMap = new Map(patientRows.map((p) => [p.id, p]))

  return {
    logs: logs.map((l) => {
      const actor = actorMap.get(l.actorId)
      const before = (l.before ?? null) as Record<string, unknown> | null
      const after = (l.after ?? null) as Record<string, unknown> | null

      let patientName =
        auditMetaString(after, 'patientName')
        ?? auditMetaString(before, 'patientName')
        ?? auditMetaString(before, 'fullName')
      let dossierNumber =
        auditMetaString(after, 'dossierNumber')
        ?? auditMetaString(before, 'dossierNumber')
      let numeroDevis =
        auditMetaString(after, 'numeroDevis')
        ?? auditMetaString(before, 'numeroDevis')

      if (l.entity === 'devis') {
        const d = devisMap.get(l.entityId)
        if (d) {
          patientName = patientName ?? d.patient.user.fullName
          dossierNumber = dossierNumber ?? d.patient.dossierNumber
          numeroDevis = numeroDevis ?? d.numeroDevis
        }
      }

      const patientId =
        l.entity === 'patient'
          ? l.entityId
          : (auditMetaString(after, 'patientId') ?? auditMetaString(before, 'patientId'))
      if (patientId && (!patientName || !dossierNumber)) {
        const p = patientMap.get(patientId)
        if (p) {
          patientName = patientName ?? p.user.fullName
          dossierNumber = dossierNumber ?? p.dossierNumber
        }
      }

      return {
        id: l.id,
        action: l.action,
        entity: l.entity,
        entityId: l.entityId,
        before,
        after,
        createdAt: l.createdAt.toISOString(),
        actor: {
          id: l.actorId,
          role: l.actorRole,
          fullName: actor?.fullName ?? 'Utilisateur inconnu',
        },
        context: {
          patientName: patientName ?? null,
          dossierNumber: dossierNumber ?? null,
          numeroDevis: numeroDevis ?? null,
          patientId: patientId ?? null,
        },
      }
    }),
  }
}
