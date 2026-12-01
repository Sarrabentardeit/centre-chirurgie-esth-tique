/**
 * Test des correctifs réclamation gestionnaire (sur patient existant, devis jetables).
 * Usage: npx tsx scripts/test-devis-letter-inherit.ts
 */
import 'dotenv/config'
import { prisma } from '../src/lib/prisma.js'
import * as gestionnaireService from '../src/modules/gestionnaire/gestionnaire.service.js'
import * as medecinService from '../src/modules/medecin/medecin.service.js'

const MARKER = `__TEST_LETTER_INHERIT_${Date.now()}__`
const LETTER_V1 = `<!--TEST_LETTER_V1-->\n<p>Correction texte version 1 — ${MARKER}</p>`

function assert(cond: unknown, msg: string): asserts cond {
  if (!cond) throw new Error(`FAIL: ${msg}`)
}

async function main() {
  const results: string[] = []
  const createdDevisIds: string[] = []

  try {
    const gest = await prisma.user.findFirst({
      where: { role: 'gestionnaire' },
      select: { id: true },
    })
    assert(gest, 'Aucun compte gestionnaire en base')
    const gestionnaireId = gest.id

    // Patient déjà prêt pour devis (évite create User — schéma users local hors sync)
    const patient = await prisma.patient.findFirst({
      where: {
        status: {
          in: [
            'rapport_genere',
            'rapport_modifie',
            'devis_preparation',
            'devis_envoye',
            'devis_accepte',
          ],
        },
      },
      orderBy: { updatedAt: 'desc' },
      select: {
        id: true,
        status: true,
        dossierNumber: true,
        phone: true,
        ville: true,
        pays: true,
      },
    })
    assert(patient, 'Aucun patient prêt pour devis')
    results.push(`OK patient ${patient.dossierNumber} (${patient.status})`)

    const last = await prisma.devis.findFirst({
      where: { patientId: patient.id, deletedAt: null },
      orderBy: { version: 'desc' },
      select: { version: true },
    })
    const baseVersion = (last?.version ?? 0) + 1

    const v1 = await prisma.devis.create({
      data: {
        patientId: patient.id,
        gestionnaireId,
        statut: 'envoye',
        version: baseVersion,
        numeroDevis: `MC-TEST-${Date.now().toString().slice(-6)}`,
        lignes: [
          { description: 'Honoraires TEST', quantite: 1, prixUnitaire: 4500, total: 4500 },
        ],
        total: 4500,
        currency: 'EUR',
        notesSejour: 'cliniqueNom=Clinique Test;cliniqueNuits=2;hotelNom=Hotel Test;hotelNuits=3',
        customContent: LETTER_V1,
        envoyeAt: new Date(),
      },
    })
    createdDevisIds.push(v1.id)
    results.push(`OK setup v1 id=${v1.id} version=${v1.version}`)

    // --- Test 1 : nouvelle version hérite de la lettre (via devisId source) ---
    const { devis: v2 } = await gestionnaireService.upsertDevisDraft(gestionnaireId, patient.id, {
      lignes: [
        { description: 'Honoraires TEST', quantite: 1, prixUnitaire: 4600, total: 4600 },
      ],
      total: 4600,
      currency: 'EUR',
      notesSejour: 'cliniqueNom=Clinique Test;cliniqueNuits=2;hotelNom=Hotel Test;hotelNuits=4',
      nouvelleVersion: true,
      devisId: v1.id,
    })
    createdDevisIds.push(v2.id)

    assert(v2.id !== v1.id, 'v2 doit être un nouvel enregistrement')
    assert(v2.version === baseVersion + 1, `version attendue ${baseVersion + 1}, reçu ${v2.version}`)
    assert(
      typeof v2.customContent === 'string' && v2.customContent.includes('Correction texte version 1'),
      'customContent non repris sur la nouvelle version',
    )
    assert(v2.customContent === LETTER_V1, 'customContent doit être une copie exacte de v1')
    results.push('PASS Test 1 — nouvelle version reprend customContent (via devisId)')

    // Soft-delete v2 pour forcer une vraie création ensuite
    await prisma.devis.update({
      where: { id: v2.id },
      data: { deletedAt: new Date() },
    })

    // --- Test 1b : sans devisId, retrouve quand même la dernière lettre ---
    const { devis: v3 } = await gestionnaireService.upsertDevisDraft(gestionnaireId, patient.id, {
      lignes: [
        { description: 'Honoraires TEST', quantite: 1, prixUnitaire: 4700, total: 4700 },
      ],
      total: 4700,
      currency: 'EUR',
      notesSejour: 'cliniqueNom=Clinique Test;cliniqueNuits=2;hotelNom=Hotel Test;hotelNuits=5',
      nouvelleVersion: true,
    })
    createdDevisIds.push(v3.id)
    assert(
      typeof v3.customContent === 'string' && v3.customContent.includes(MARKER),
      'sans devisId, la lettre précédente doit quand même être reprise',
    )
    results.push('PASS Test 1b — héritage sans devisId source explicite')

    await prisma.devis.update({
      where: { id: v3.id },
      data: { statut: 'envoye', envoyeAt: new Date() },
    })

    // --- Test 2 : enrichissement médecin ---
    const { devis } = await medecinService.getAllDevis()
    const row = devis.find((d) => d.id === v3.id)
    assert(row, 'devis v3 introuvable dans getAllDevis médecin')
    assert('phone' in row.patient, 'champ phone absent du payload médecin')
    assert('ville' in row.patient, 'champ ville absent du payload médecin')
    assert('pays' in row.patient, 'champ pays absent du payload médecin')
    assert(Array.isArray(row.patient.formulaires), 'formulaires absents du payload médecin')
    assert(Array.isArray(row.patient.rapports), 'rapports absents du payload médecin')
    assert(
      typeof row.customContent === 'string' && row.customContent.includes(MARKER),
      'customContent absent côté médecin',
    )
    results.push('PASS Test 2 — getAllDevis enrichi + customContent visible médecin')

    // --- Test 3 : sans héritage (contrôle négatif simulé via lettre vide source) ---
    await prisma.devis.update({
      where: { id: v1.id },
      data: { customContent: null, deletedAt: new Date() },
    })
    await prisma.devis.update({
      where: { id: v3.id },
      data: { deletedAt: new Date() },
    })
    // Plus aucune lettre active : nouvelle version ne doit pas inventer LETTER_V1
    const emptySource = await prisma.devis.create({
      data: {
        patientId: patient.id,
        gestionnaireId,
        statut: 'envoye',
        version: baseVersion + 10,
        numeroDevis: `MC-TEST-EMPTY-${Date.now().toString().slice(-4)}`,
        lignes: [{ description: 'X', quantite: 1, prixUnitaire: 1, total: 1 }],
        total: 1,
        currency: 'EUR',
        customContent: null,
        envoyeAt: new Date(),
      },
    })
    createdDevisIds.push(emptySource.id)
    const { devis: vEmpty } = await gestionnaireService.upsertDevisDraft(gestionnaireId, patient.id, {
      lignes: [{ description: 'X', quantite: 1, prixUnitaire: 2, total: 2 }],
      total: 2,
      currency: 'EUR',
      nouvelleVersion: true,
      devisId: emptySource.id,
    })
    createdDevisIds.push(vEmpty.id)
    assert(
      !vEmpty.customContent || !String(vEmpty.customContent).includes(MARKER),
      'ne doit pas hériter d’une lettre soft-deleted / absente',
    )
    results.push('PASS Test 3 — pas d’héritage fantôme si source sans lettre')

    console.log('\n=== RÉSULTATS ===')
    for (const line of results) console.log(line)
    console.log('ALL PASSED\n')
  } catch (e) {
    console.error('\n=== ÉCHEC ===')
    for (const line of results) console.log(line)
    console.error(e instanceof Error ? e.stack ?? e.message : e)
    process.exitCode = 1
  } finally {
    if (createdDevisIds.length) {
      await prisma.devis.deleteMany({ where: { id: { in: createdDevisIds } } })
      console.log(`Cleanup: ${createdDevisIds.length} devis de test supprimés`)
    }
    await prisma.$disconnect()
  }
}

main()
