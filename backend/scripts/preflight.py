"""
Pre-deployment check for the portal database. Read-only: it opens one
transaction to prove it can write and rolls it back.

    cd backend
    python scripts/preflight.py                # one uvicorn worker, as the portal runs
    python scripts/preflight.py --workers 2

Each line is OK, WARN (works, but look at it) or FAIL (fix before going live).
Exit code is 1 if anything failed.
"""

import argparse
import hashlib
import os
import statistics
import sys
import time
from pathlib import Path

BACKEND = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(BACKEND))

# The reviewed version of every file this change touched. A mismatch means the
# copy here is older (or newer) than the one that was tested.
EXPECTED = {
    ".gitignore": "a25d664a26df0f1f3e62f9dda9dd2be273894f7270440cb9d413faf90057e03c",
    "DQ_IT_Validation/Orchestration/Source_Validation_Script.py": "a55b4990c013f044e5c4ef7ded1f38e84b3b39e7bbb00923985827714c0f54ff",
    "DQ_IT_Validation/Orchestration/Target_Validation_Script.py": "e03cef89de8e4f48c577906cd6e68d720efd344e64c8fc55a6327159d9bed576",
    "DQ_IT_Validation/Src_to_Trgt_Validation_Script.py": "3b3d352ed911ef433f25536d75bcecfeb17d5ed225b914b97541619ba65c7323",
    "DQ_IT_Validation/Streamsets/Final_pipeline_extractor.py": "e9c13167f08dbed585832d7c361493625d4d2af9638d739bd4fec03dce75fc42",
    "DQ_IT_Validation/Streamsets/Simplified_extractor.py": "c09aea3c081f32b9d33c368074f1bb07dce7f696f40164b8a43abc6931c8be7b",
    "DQ_IT_Validation/snowflake_comparison.py": "48cb34df747a2c6260836271769a6e6ecb813bb10c91e10d03170b8dcec46082",
    "DQ_IT_Validation/source_connectors.py": "092951b073678c236c69fb3feee71f0d6e8ec8d5894cb7feb993e8c374609ead",
    "DQ_IT_Validation/validation_config.example.json": "9eb1830dcfdeb6c949f82865f8bb7ca2060a5daf359298700d367f994cfba9bf",
    "Readme.md": "ce47eed64f753b09f9a4e32ac43661010330817e365b94da0785b9d8b6283eb9",
    "backend/.env.example": "34257b08447851003e4bc4024f72fb5dc7f9f2a8fa55d8b85397767873a8f663",
    "backend/app.py": "2527e0131d9e4c115cefac9296fea13a11fd1c46a1fcbe2f71dbd47846ba79fb",
    "backend/assistant/knowledge/portal_overview.md": "115035630b0c2520fddde1864d863859cb3a1eb6cc58692d5ff8d022419e9986",
    "backend/assistant/memory.py": "d0a96d52e4979156502b11f7b682ed27fbe5c04b29c4ee8dab6e20d32ad22c06",
    "backend/assistant/portal_map.py": "131e96e99b5e118ba7782dafa3f0e6efc80ae0b08cdd87c646337afddc47c9ec",
    "backend/assistant/tests/test_navigation.py": "0e21b6901cecc71f3ac0ed5542b8a0633415391a63259182e2c7f122eefe57e1",
    "backend/assistant/tests/test_prompt_regression.py": "230f31ed42f1280ff8a4e6cfe6f1d96d1553315cb9627d2999df38013f55f7cc",
    "backend/audit.py": "c0dd9739139c95b7e537f306a3b95951e559a7a001dc7902c9d2130f50a37a05",
    "backend/auth.py": "06769ad13026c823e5fc5bfe0754333c5065e01b76240ed9715b82d0be7c305c",
    "backend/bdc_admin.py": "4c3ed01f29e04fae9c5a45fb977dfcffe796d5f831875e7591faafe44240b873",
    "backend/chunk_explorer.py": "cf51767e4ec741f5611d4046876bb5cf14e2659a574030cf99b1c6c0ea72fd27",
    "backend/communication_center.py": "06689457540bde35ff0c96ce9b4cbe597253d729822c0147585a14a32380727a",
    "backend/consolidated_report.py": "5166dabd4c3dcc36aa426a9fc488494e8b48bf7a1b87f87abc746d488964adcf",
    "backend/cortellis.py": "47afdcc01c32efbc13887f686f7e0570db13bb5c2d0bc361453015a068e326e4",
    "backend/data_api.py": "9e8ac64aaffdd4c9f9c5e00ef54a65ee105c44bb9f74b2bd1c046796ad0aadeb",
    "backend/data_api_mcp.py": "1e9338966edbc897ccefe9786814cace1128a81ce9e05ce2021a865937b41852",
    "backend/data_api_store.py": "514f39809567e6c057c91d4e81832773af5a1cb7a246bec2c99dd4c8aec87af3",
    "backend/data_shuttle.py": "02856b29faa7de768f5309fe422d83947f17d85d69e9da983dfcd69574faa65a",
    "backend/db.py": "2f57e871e9dc4b14773e57301b729e5ee95fbe3cbeba84239a1979d609d7716a",
    "backend/dq_config.example.json": "925bdb78f94d6f45d15f1d7fdb590b777b2677f7f0f8315b77d5c9ba0b67fb01",
    "backend/epod.py": "776f435730df39ceb50af298dd739189611e3701ad6aee785727727135ec515d",
    "backend/fda.py": "cf9b36250a070e3318b9e666dee3da8885b64c486689a548a017887afd20674c",
    "backend/fuzzy_search.py": "27580b356e0270860b19558e5d8586c47ab1f6217a0f11d60c07da49e0649327",
    "backend/haq.py": "66758dccffd5c60eb3bdaf8fed1c36c3ea0f921df287bcb324c2aeeb5e868d12",
    "backend/immbot.py": "338542a6e2525208d131d0414931fc7b60dbe4fc6864f894d4fa566bde1cb9cd",
    "backend/ingestion_lab.example.yaml": "506b94772b25864fa75be08dd0b5109b41df0ced74481f0296072559879020b0",
    "backend/ingestion_lab.py": "d1138c061106444b711bca47032c5c835d206a8a952e9af81badae24d3b05d90",
    "backend/it_streamsets.py": "62124b0e42d2e8c429a62bc128f92187f390e6b87080198427473bfec131b493",
    "backend/like_search.py": "eb43ee7f7ed1ba0f7440ea29ddad55a27d7e5ed8ec18875f1f5c7fb5c3108dfb",
    "backend/migrations/smarthub_core/V001__core_schema.sql": "b23ad4e2748c3edd1a69526b8396669a7940aa04dd22a07548c80237765d328f",
    "backend/migrations/smarthub_core/V002__audit_search_index.sql": "a73e0da8586c9ce7fb37a13c20ad9fdc565e63fb91c29299e564996fd0957bec",
    "backend/migrations/smarthub_core/V003__it_validation_runs.sql": "58f912c50226d89b2fb0761e42141bd8926abd60edfdd8cc6cf4a8ec98d07bcd",
    "backend/migrations/smarthub_core/V005__ingestion_lab.sql": "959e43b23fa75687db2539348edc31d02f2fcd8d40e97856a0b2215050d724ff",
    "backend/migrations/smarthub_core/V008__pg_studio_workspace.sql": "9d34d8f0d50678ac34114410205279fc3043e0968be0686125eea79beb1e0ff1",
    "backend/migrations/smarthub_core/V012__system_logs.sql": "7afb01a11e393e66385e95039452a8be021fd48d0bc0ae01d9f30a4cc93f561d",
    "backend/migrations/smarthub_core/V013__system_log_hits.sql": "68b87544b88c78ed2469f642ce4ef68e48aa470095475c672f9766d208963d36",
    "backend/migrations/smarthub_core/V014__pipeline_validation_runs.sql": "26a50161cd0ffa93323f3d367db3c12abbdd6b9b1af22753b8faf5e7496f0896",
    "backend/nipo.py": "fc82c814445dbc203fee704c1fa6116edb1eb7ed7ea6445c1f880d3496cc7244",
    "backend/pipeline_runs.py": "bc3ba5169d32695d056234982aa864625d95b783798fb482db64c0b5bfc6508d",
    "backend/pipeline_transforms.py": "18a5b79dc188c95672eb73d4ca37b65e5c4e24c2de7e3bb09f3aed431635a49d",
    "backend/pipeline_validation.py": "d0e19325f8b8274ebc52bb40eb565e245fcb71e912ae844687806dc99a40b518",
    "backend/postgres_studio.py": "0dbb0584c1edd8dd72d65ff2df11181d33b70a8b361b5da3ee9e629743f18797",
    "backend/release_notes.py": "f1114f94d9ea1bc740b3048e6e38fc7cff767d6a0adc132a6e1ca38da9d28cb9",
    "backend/requirements-dev.txt": "d53b81c1fc6e78a7e300a639a122a3b7588ce657f8d547744273bb3014184392",
    "backend/scripts/check_config.py": "c3d9d78be051852f8a2dbb3a8aca9be72b9c1659cd1fbd6f90daab585484b90c",
    "backend/scripts/check_timestamps.py": "78f4df3012ea5e75c1d8682497f06b9edd68c80a9d84248d34e3fa12058a94fd",
    "backend/scripts/migrate_sqlite_to_postgres.py": "85c73dc2ae5b83f1dffe1df4ae35766f1011fc79929dfac1742c5308cdedd97e",
    "backend/scripts/retrieval_demo.py": "50f2fddfa35ed2015c7bd45028b79ad594a307da6628e3380455fbb188e98232",
    "backend/sf_pool.py": "f0d0bf1ca599099f5ef131889ae999bae402b57550ab811de2c0671615dd435f",
    "backend/snowflake_copier.py": "d995784d1e6382c66b3ee10871e803aafbdf7df53522efbcf402d390450fef98",
    "backend/snowflake_query_runner.py": "796acc6e6ffb4bac6844b35d2182a4b8433bc5fea9ec096f656dc4559c319da2",
    "backend/snowflake_sql.py": "46287db1b8814d7c65533225d298ec463ac6bdd460e0819e4e29c7f682627c43",
    "backend/streamsets_extractor.py": "263918e45a4b88237a7e96dbd8cf9319212d12631d631ca27accd1ce459b45a9",
    "backend/system_logs.py": "d86e4a86b88a30f9b189538a91efd8c7793699302f23f665c553915469ae7f4e",
    "backend/tests/test_bdc_executive.py": "25137426a5774ed154ab957e954b1d9fc7a493aef120a79e802c4ce109b95fe9",
    "backend/tests/test_chunk_explorer_cascade.py": "78a8636fb3478c28d50fa1ebbecf024b43576c60482a03580cd8f22b067d748c",
    "backend/tests/test_data_api_retrieval_pg.py": "213f99c233fd9ba78f975ecca4693dfb0ac42290ceaf19ba8c0c3ef473a96d6c",
    "backend/tests/test_duplicate_count_query.py": "b5770f2dbd91ae7305a2c1cdf15cb439142fa7c63b38b8521bc9a81e8ce76c32",
    "backend/tests/test_extractor_calls.py": "a4d340f658d52a131f335a73f022286ec44dcbbf43527caa24d5a7e950fbdf09",
    "backend/tests/test_immbot_chunks.py": "a93686bdc59de1a4a75704b6435f7215d3ed46b1da8c4c8725e7910e0d3b2919",
    "backend/tests/test_immbot_snapshot.py": "e847e3625573bf314087e1436ba5b0e51eb430d761c428b48aa5788c61f14bce",
    "backend/tests/test_ingestion_lab.py": "49c2af38edfa23615f299857b00a784a84b632a8d3ed940e1b0bf26fe3d1c61e",
    "backend/tests/test_it_checks_api.py": "7f4412b7b97efc7dce86716de7fc20b529f42f9bf12f524fd24878409543ad45",
    "backend/tests/test_it_streamsets.py": "b2c24efcdcdd34d14ca1bef4c31367d29fea2be2d700ea23c0b5dc7246252e3e",
    "backend/tests/test_it_validation_plan.py": "8033f0bf9afb24bab1afe61671b7a82ed8c021ad2aaa7a1dbfbeb80e27d8e725",
    "backend/tests/test_pipeline_runs.py": "60c0f11aee211007dd12d795588c187e492dd97f335a9442948b411b4f280a75",
    "backend/tests/test_release_changes.py": "40405a290ae87a318d0141044e210a72cd037dfd398e77334f82db04df5b8607",
    "backend/tests/test_report_table.py": "d53e50b1f81c82b12c22766078e762f3abcc6e42e9dc5a298f939da44ad7042a",
    "backend/tests/test_rimdocs_cascade.py": "238726d4f2d86bd6926addcf507a87e13a7f2ffb975d61a153c17d853aa96159",
    "backend/tests/test_run_identity.py": "97f83e386f03e279ae71a726271a6ba7d3197902289eccf25b269cebc1f6f758",
    "backend/tests/test_search_text.py": "546524eedb4c58412b2d851c29e31fd8c39cdf6b33e71e956aadda5ed5632efc",
    "backend/tests/test_sf_pool.py": "78f12e53b04f09242a9ac3f08e3eaf7c220f4962337e51705ef057ca4fe4ddd9",
    "backend/tests/test_source_connectors.py": "667a3b64ee07f92deedc43e9e8c53b7649124f07aba664314a8b0badc5095612",
    "backend/tests/test_system_logs.py": "ddfe968656c46c18a3482e637a2ed1402bc022953c687623f0b0944947b6b505",
    "backend/unstructured.py": "c1bfcdfb72898d6687df9aef0a1ebe81756b7c4b548c0414a2ee7c0b1f6ab614",
    "frontend/public/sh_logo_small.svg": "4f9773895a23dd08090acb71ee0e6964251d0a1efde138ef05c8550209ac9980",
    "frontend/public/sh_logo_small_black.svg": "9baf078200653c84f00cc0fff59ac0eba0ac085435fd051fafe345e2a153ccab",
    "frontend/server.mjs": "0bf40e2d2136890cbde08532048ffe14b05ef615c04882a7c4f4e70658697e5c",
    "frontend/src/App.jsx": "825ec59bab1a74bc10ce3892385ae125fa4c635d1a44e3483bfa08a32e290f26",
    "frontend/src/assistant/AssistantAvatar3D.jsx": "1347efbee02f48688a411fa34c56132c65b1d5ce2c7b5f18be7c801b47613308",
    "frontend/src/assistant/FloatingAssistant.jsx": "744c9419ea9303d6926f6ea3f42b53b26d32dd6b0105b09721f8468a6842ccff",
    "frontend/src/assistant/assistantActions.js": "a6658eae310d49e04995229b00905b8c175802dbf2fa755f606533450bd8fa40",
    "frontend/src/assistant/pageTips.js": "e7ce501f8b3109ebd72ac9a4d366c27eb283c6791e7256ed1ab3c6d3c9c42c67",
    "frontend/src/assistant/test/preview.html": "21ddc1bb0ef4513ee9ecbc7e896ab83ba51c1373445ecd72a8c7f6ecbb642905",
    "frontend/src/assistant/useAzureVoice.js": "f6876addde93b00a14ac4abb718e693981ba148cbddbee63c7813a3177b428aa",
    "frontend/src/components/Breadcrumbs.jsx": "9d73107f917e268aac9469f724837005b0db524f26fc8e6d20a6bea83432ba28",
    "frontend/src/components/Sidebar.jsx": "b89d23044e662636dab499104a9098a22a6cfb3eaa6745cf8eb05451b8119133",
    "frontend/src/config/tools.js": "80b124b87152ad53ae8a6731e9c08a09552f2cf9fa81db25b9da167d9f018039",
    "frontend/src/context/AssistantSettingsContext.jsx": "b8bf6716815128d019fa3e9695fab6f29adcb97aa28d2df97028324f9b525ca8",
    "frontend/src/context/AuthContext.jsx": "e4d34a9322767b746a784ef2585ece4617050f4e2c3f07ec308878939552f7ee",
    "frontend/src/context/RBACContext.jsx": "9b0fd593ba7096ad6b68422387bb73fa8f59af4cbf92f8bd4f569f0d0d2b8a2d",
    "frontend/src/context/SessionTimeoutContext.jsx": "100a7b2a2bddcc6a66c9ceef354fd031ab2c718e7692bd5fd9d1e7f2f519b5e3",
    "frontend/src/hooks/usePageTracking.js": "fecb20119a19bc4a099a9e01f770845b173cc989859b6b5f95da5f206f1b83fb",
    "frontend/src/hooks/useRailCollapse.js": "adde3058f583cd75a4ef9e200065ac6fe496af82bbbad1909938ac708f6dbb4e",
    "frontend/src/index.css": "44f3abc4588cf2d471b648606323a3fcd4d357b7db40904c4e5aefb0756311d7",
    "frontend/src/main.jsx": "d38717e0a219070563e62dbbbf3e9a7c6c34915a31579b4ada24f8c90f0cf4bd",
    "frontend/src/pages/AuditPage.jsx": "b0bb5cf4f72e28f44642ec4f58c27c8e2143b1509b047d2d66d8937e9bc41c8c",
    "frontend/src/pages/BusinessDefinedChecks.css": "a7ae016fdaaa3fde3ff50204c3329be2d8203b1ce98cb02d9180e10a41771e89",
    "frontend/src/pages/BusinessDefinedChecks.jsx": "4a4ad41628d6a633fcd7186d1589fb32646c9fcd3e2cdd02b8773c7e466ea62f",
    "frontend/src/pages/DQEngine.jsx": "80bc8a87064f4820109d8693879cc1986041db6b865e5509d35f7562d5edcf3e",
    "frontend/src/pages/Dashboard.jsx": "be8f1f1db53237e69146c2a7756e4498e031841342915ea0155ef0b5d985468a",
    "frontend/src/pages/ExecutiveView.jsx": "26367a9d5085030d510febc46e85b9f646ac620134669319081c1edf2ba45088",
    "frontend/src/pages/FuzzyMatch.css": "043e3b48abce51a3a3d73efb855f7ca8b5099449b5956e127fb2f1083ec952c2",
    "frontend/src/pages/FuzzyMatch.jsx": "b4e0c1d3543934a607614fc02ce18757d4e706522c3838da52fa7e3c4f947e0e",
    "frontend/src/pages/ITChecks.css": "edcdc73fe7ac3f505606276ad7f65d59051e87efeee198bfdd471ed1603fd456",
    "frontend/src/pages/ITChecksView.jsx": "60970985260f91b5a44d3bf785ac7d17e4d33d41eb3b8783be086d2938cbdd9a",
    "frontend/src/pages/IngestionLab.jsx": "8eb0506730013163ceb7ec6c8407de1fe7024a09b59387254cfca774c39db021",
    "frontend/src/pages/PipelineValidation.jsx": "ef1cb823ab816b29f479f92946aa933d9a21f34fc67f26ff3551605ec02c9d6d",
    "frontend/src/pages/SafetyDQ.jsx": "3adda628d720637a7c3f56ce178c9ff8641046d3210e3e00f77d8fdcf5a52358",
    "frontend/src/pages/SystemLogs.css": "85bb05e09585a0921ccc46406e8d03729830e422c63b61efc143238b50bef99b",
    "frontend/src/pages/SystemLogs.jsx": "12a66b12154cfc8780694538ec203a263b000b91f97d02adea455b06a8d40044",
    "frontend/src/pages/Unstructured.jsx": "fdd0f074a0a224a06256e9214720bf322c8e128f337a5753d525bdd3400443a2",
    "frontend/src/pages/UserManagement.jsx": "2a6470a4c0ca62cb339782f6b1278a29e9af6d628a979f6a91e05f77ee60b682",
    "frontend/src/pages/components/ChunkExplorer.jsx": "165d8e21b12b1b928b78b7c75f502b056fa6bfd8013c4ba5a594bc679d7a401f",
    "frontend/src/pages/components/CommunicationParts.jsx": "fefa6a4930093da06874349d85b8fa8936c4865ff1a8bd06fa4c2e8d2cec6391",
    "frontend/src/pages/components/CommunicationWelcome.jsx": "def26769c4e52a54e12f805abf4891ed01cdc4fc957ffd1d6919e41e8027080f",
    "frontend/src/pages/components/CortellisExplorer.jsx": "bb61352a58d13a1ecec91ddbca89a90ef594185553ee5e48b03283f027bd79ab",
    "frontend/src/pages/components/EpodExplorer.jsx": "2e4c4775f81fbd02f29a29a44ce4190c0e48ede50fdc5df4b383e2bf9dd3f553",
    "frontend/src/pages/components/FDAExplorer.jsx": "3a2f443d9ffb04e11be95cbc0cb1e8b1a7aa8695c19736762e06dcfb95422c87",
    "frontend/src/pages/components/ImmbotExplorer.jsx": "1ab86259f7b76439680d358826eafb77af61c124fc2da7a21939ae2121b47aaa",
    "frontend/src/pages/components/NipoExplorer.jsx": "64217dc5af5f7f3ad44a1fc1247cbbc2ac95324660bcb2b3b91723de912a12b8",
    "frontend/src/pages/components/RailBits.jsx": "fa70b712599d87928e97162e3cddead394f6466e27f71c1e8c81da14f3e64192",
    "frontend/src/pages/components/UnstructuredWelcome.jsx": "890b079a7dee36e0a200ad07851b33e5f4a9b39039193b953e6c75199063f38d",
    "frontend/src/pages/components/VirtualRegulatorExplorer.jsx": "14f14612b3250b2017c8a51bb5f78ba0da9aa425c0569c375ea4d7f936d2bf5c",
    "frontend/src/pages/components/VrExternalExplorer.jsx": "87a4152e9e70ce706789e9b56fb6d4c2e148c09c4441db3c16ec66fda347a622",
    "frontend/src/pages/components/VrExternalTable.jsx": "cb76b3e64f16a213c4c8c87c0d461571b50e7f3909bb95a60841ce8adc7c6d3f",
    "frontend/src/pages/dataApi/DataApiTableView.jsx": "4538a58997e678f3f22ecf983633de1c60e9347f23ae27a45ce7577c1a50f941",
    "frontend/src/pages/dataApi/dataApi.css": "fa552887a686377574bc52bed9187d0bebe384d7d507526ca32a1ec7b74253a7",
    "frontend/src/pages/dataApi/dataApiDocs.js": "57dca1cf847121ef4049bdc0d7f5c4f852d06ea691a98b551c962ce98a1e6879",
    "frontend/src/pages/dataApi/ui.jsx": "5061d5cf93468cd83673cb12f9496263530434f5aefddf4f624c4d0da72c9f40",
    "frontend/src/pages/dataStudio/indexer.jsx": "6e7f2a8f4b86de4b5312984782c26db9c81f2a4e143d828b9d57d0978aa6de1a",
    "frontend/src/pages/dataStudio/panes.js": "a5251cd9bee298b914b8c4242a943928b8a75cc71c82cb40b7746ba1e835c78a",
    "frontend/src/pages/dataStudio/pipelineRuns.js": "1b109b3ed3855013532ca530a093ed5db6415111d76a6960f98ba0cb7b4af68a",
    "frontend/src/pages/dataStudio/sf_pg/TableCopier.jsx": "028a80d5657573ac11a428680b1aca1a5c34aebe345eb062483978bfdfb2b446",
    "frontend/src/pages/dataStudio/sf_pg/collab.jsx": "0575a17b253a0f119c62637c1281be0c9ea14ec8f33712a9bb5faa0fc892c47f",
    "frontend/src/pages/dataStudio/sf_pg/editor.jsx": "7bbf668ad61330ed61ce8c97cb66ef94724f3328ba98214154957335e9295f94",
    "frontend/src/pages/dataStudio/sf_pg/explorer.jsx": "03be8093eb0d4cb5899f1e8454c4fbe158be116db2c44f09bf82d5bab4f44e20",
    "frontend/src/pages/dataStudio/sf_pg/grid.jsx": "b83127a9b63752a4873a0b6d88aad6c680e2a3e63a457fa4c489299fbefdcab0",
    "frontend/src/pages/dataStudio/sf_pg/paneLib.js": "d629cf014156dbb927add7fa11ded312aef7fd2c85e1e856fce74b5441bb8933",
    "frontend/src/pages/dataStudio/sf_pg/paneUi.jsx": "716d31cb1262c96e51b46cf2f2797918be32cb8ed16b1611ee02f32754cd4f90",
    "frontend/src/pages/dataStudio/sf_pg/resultViews.jsx": "67c246136da85190a0c3eb9984766b99b15b4f702a1ec8a13a6840852bfd3830",
    "frontend/src/pages/dataStudio/sf_pg/sf_pg_pane.jsx": "4c3e218914db2f12395e2688ca91201d02738f5a1b201dbb234818d99755a57e",
    "frontend/src/pages/dataStudio/sf_pg/valuePreview.jsx": "bd7cad893e01734a6acad618b46eaa445fec33a4eacfba9b584028c848e92f5c",
    "frontend/src/pages/dataStudio/sf_pg/valueViewer.jsx": "0e72118b93a268384497b5547e971bb78a337723d431056e1c1055fe8275b9d1",
    "frontend/src/pages/dataStudio/shared/studioHelpers.jsx": "f11a162013c376946b72cdf1a6f2031b2bfcf5d4ccb6092b11d59e1e343bf986",
    "frontend/src/pages/dataStudio/streamsets/StreamsetsPane.jsx": "289f4a87a90b9a034c6104eb142368938f84fdefb2df243cbbe9db46e684f7d0",
    "frontend/src/pages/dataStudio/streamsets/streamsetsModel.js": "699b39e5375df70f1abccd3e4dd651463c945f149636da5dbe5f87f4822c4f88",
    "frontend/src/pages/dataStudio/useValidation.js": "c7e8067e01d775801e7f2f3fbaab1b841a4e808b9f10ef22ba4114346d3b9f0b",
    "frontend/src/pages/dqe/crystalField.js": "cbf9962ce3aa9736fd583d607dc8c895bc04ea84f0657436cc2603762fe78ada",
    "frontend/src/pages/dqe/dqeWelcome.css": "171a726f6b6bc5a39f45c1f3e3ca3a218b492d17bc6dbc312d7759e963883a42",
    "frontend/src/pages/dqe/gateRender.js": "60ab5bff9f47c0d4ac5f94668a326d8fab01cede61e641f34069f5e5b30b7520",
    "frontend/src/pages/userManagement/access.js": "969cfa01c27ca3839fa8de278a1489092464d1528ef89aff75b18476632b8cd7",
    "frontend/src/utils/apiClient.js": "b9e1f1d4b32b1aae0d542524181583ebc90dd141d615b564af361b2475ffdef3",
    "frontend/src/utils/errorReporter.js": "9c05593ab643a0bd8bffa396ae1f22a3a4e0ecad4cede4ddf343866a51333535",
    "frontend/tailwind.config.js": "c75e5a22694513eed49bc95b43c0f7fbd6290f2d9582a9e88109be6da08e7532",
    "frontend/tests/bdc.test.jsx": "ac78d6c830ed7ac9860a7bbbe58d82bedb3cb22d2ae186a158f0ea1991b21688",
    "frontend/tests/breadcrumbs.test.jsx": "b513e8f42443f45523944266da4dbbd487da7a91d206b83e479eee64e31aa5f9",
    "frontend/tests/crystalField.test.js": "4fd4730dfe0a59a113a77cc4a79fb8ab3326ec23814671672f06276bc2096329",
    "frontend/tests/dqe.test.jsx": "774830027ff78be22de40d72c8ee7e42f6983ff3c80b8c52a351f27f70292938",
    "frontend/tests/immbotChunks.test.jsx": "ed0fd1ba1864d3881a0ce4f891b280f951513f2cfdf135247ddf4725a6f72160",
    "frontend/tests/itChecks.test.jsx": "49510c96b62b9f9fbfff976dee927b2ce58eb2b070df59bdb945064f35869abe",
    "frontend/tests/pipelineRuns.test.js": "cd74f97d1936df8a9800ea3fe8c4beb72c8f416083a5543aa093ab443fb6177b",
    "frontend/tests/pipelineValidationRuns.test.jsx": "a1a8e58dee9cc71c2e36d03d4d078f7f1d64a89c433fa348186dae6c70a4956d",
    "frontend/tests/release.test.jsx": "06fbd32a1598d7479bb887d21f161f1bbf3aa6bd9b274ec3a76049e86299c81b",
    "frontend/tests/rimdocsCascade.test.jsx": "8486d9c57927f46136c24e416f31b1e61c7f0fa739e8f8ccddc9bf52e0776f47",
    "frontend/tests/studioExplorer.test.jsx": "0270586122d784c48bcb14741af77d200258fe0a880107dbc5c18dca2d0b4066",
    "frontend/tests/studioProfile.test.jsx": "a0434a660cb1e629b1ef4a1cc25e2c98c9e720e376ec82adaa5ccefd047182f5",
    "frontend/tests/studioTips.test.jsx": "74e09807da8b870efc8cbe3561fc8f8b3c0fd1d09e8d3c2ed122c0bf53ecde4c",
    "frontend/tests/studioValueViewer.test.jsx": "d6c2851fee5b93bad454a64beb2f36dc29ca43c6d30e94da2037e89913d88559",
    "frontend/tests/systemLogs.test.jsx": "8ed5e7e164f504a95c4e779c4356645342887518aa5df74f3c90e88884d0be9f",
}

TABLES = [
    "audit_log", "assistant_settings", "rbac_custom_roles", "rbac_user_overrides",
    "rbac_user_permissions", "rbac_meta", "email_templates", "email_history", "email_scheduled",
    "sf_query_history", "sf_saved_queries", "pg_query_history", "pg_saved_queries", "release_notes", "release_note_snapshots",
    "data_apis", "data_api_tables", "data_api_requests", "data_api_rate_windows",
    "data_api_embedding_models", "data_api_vector_registrations", "data_api_contracts",
    "data_api_search_settings", "assistant_user_memory", "schema_migrations",
    "it_runs", "it_run_logs", "ingestion_runs", "ingestion_run_logs", "pv_runs", "pv_run_events",
]

results = []


def report(level, what, detail=""):
    results.append(level)
    print(f"{level:<5} {what}" + (f": {detail}" if detail else ""))


def file_hash(path: Path) -> str:
    # Same normalisation as the migration checksums: line endings, a byte-order
    # mark and trailing whitespace at the end of the file don't count.
    text = path.read_bytes().decode("utf-8-sig").replace("\r\n", "\n").rstrip()
    return hashlib.sha256(text.encode("utf-8")).hexdigest()


def check_files():
    for rel, digest in EXPECTED.items():
        path = BACKEND.parent / rel
        if not path.exists():
            report("FAIL", f"{rel}", "missing")
        elif file_hash(path) != digest:
            report("FAIL", f"{rel}", "differs from the reviewed version - copy the latest one in")
    gone = BACKEND / "migrations" / "data_api_search_pg.sql"
    if gone.exists():
        report("WARN", "migrations/data_api_search_pg.sql", "obsolete, delete it")
    broken = []
    for py in sorted(BACKEND.rglob("*.py")):
        if any(part in (".venv", "venv", "node_modules", "__pycache__") for part in py.parts):
            continue
        try:
            compile(py.read_bytes(), str(py), "exec")
        except SyntaxError as e:
            broken.append(f"{py.relative_to(BACKEND)}: line {e.lineno}: {e.msg}")
    if broken:
        for b in broken:
            report("FAIL", "syntax error", b)
    if not any(level == "FAIL" for level in results):
        report("OK", "code", f"{len(EXPECTED)} changed files match the reviewed version; everything compiles")


def check_env():
    import assistant.env  # noqa: F401  loads backend/.env, as the server does at startup
    import db
    if os.environ.get("AZURE_TENANT_ID", "").strip():
        report("OK", "AZURE_TENANT_ID", "sign-in pinned to the configured tenant")
    else:
        report("FAIL", "AZURE_TENANT_ID", "not set - every sign-in is refused")
    s = db.settings()
    if not s.dsn:
        report("FAIL", "SMARTHUB_DB_DSN", "not set (environment or backend/.env)")
        return False
    dsn = s.dsn.lower()
    local = any(h in dsn for h in ("localhost", "127.0.0.1"))
    if not local and "sslmode=require" not in dsn and "sslmode=verify" not in dsn:
        report("WARN", "SMARTHUB_DB_DSN", "no sslmode=require - add it for RDS")
    else:
        report("OK", "SMARTHUB_DB_DSN", f"schema {s.schema}, pool {s.pool_max}, auto-migrate {s.auto_migrate}")
    stale = [v for v in ("ASSISTANT_PG_DSN", "DATABASE_URL", "PG_HOST", "PG_SCHEMA", "DATA_API_METADATA_DSN")
             if os.environ.get(v)]
    if stale:
        report("WARN", "old variables still set", ", ".join(stale) + " (no longer used; remove)")
    return True


def check_database(workers: int):
    import db
    try:
        raw = db.open_connection(application_name="smarthub-preflight")
    except Exception as e:
        report("FAIL", "connect", str(e))
        return
    try:
        raw.autocommit = True
        cur = raw.cursor()

        cur.execute("SHOW server_version_num")
        version = int(cur.fetchone()[0])
        if version < 120000:
            report("FAIL", "PostgreSQL version", f"{version // 10000} - 12 or newer is required")
        else:
            report("OK", "PostgreSQL version", str(version // 10000))

        times = []
        for _ in range(10):
            t = time.perf_counter()
            cur.execute("SELECT 1")
            cur.fetchone()
            times.append((time.perf_counter() - t) * 1000)
        rtt = statistics.median(times)
        if rtt > 20:
            report("WARN", "round trip to the database", f"{rtt:.1f} ms - the backend should run in the same "
                   "region/VPC as the database (expect ~1 ms)")
        else:
            report("OK", "round trip to the database", f"{rtt:.1f} ms")

        pending = db.pending()
        if pending:
            report("FAIL" if not db.settings().auto_migrate else "WARN", "migrations pending",
                   ", ".join(f"V{m.version:03d}" for m in pending)
                   + ("" if db.settings().auto_migrate else " - run python db.py migrate"))
        else:
            cur.execute(f'SELECT version, checksum FROM "{db.schema()}".schema_migrations')
            applied = dict(cur.fetchall())
            edited = [m for m in db.migrations() if applied.get(m.version) not in m.accepted]
            if edited:
                report("FAIL", "migrations", "applied files differ from the ones here: "
                       + ", ".join(f"V{m.version:03d}" for m in edited))
            else:
                report("OK", "migrations", f"all {len(applied)} applied, checksums match")

        cur.execute("SELECT table_name FROM information_schema.tables WHERE table_schema = %s", (db.schema(),))
        have = {r[0] for r in cur.fetchall()}
        missing = [t for t in TABLES if t not in have]
        if missing:
            report("FAIL", "tables", "missing: " + ", ".join(missing))
        else:
            report("OK", "tables", f"all {len(TABLES)} present")

        cur.execute("SELECT to_regclass(%s)", (f"{db.schema()}.audit_log_search_trgm_idx",))
        if cur.fetchone()[0] is None:
            report("WARN", "audit search index", "pg_trgm wasn't available, so Audit Log search scans the "
                   "table. Ask the DBA to run CREATE EXTENSION pg_trgm, then CREATE INDEX from "
                   "migrations/smarthub_core/V002")
        else:
            report("OK", "audit search index", "present")

        cur.execute("SELECT has_schema_privilege(%s, 'CREATE'), has_schema_privilege(%s, 'USAGE')",
                    (db.schema(), db.schema()))
        can_create, can_use = cur.fetchone()
        if not can_use:
            report("FAIL", "privileges", f"no USAGE on schema {db.schema()}")
        elif not can_create:
            report("WARN", "privileges", "no CREATE on the schema - future migrations need a role that has it")
        else:
            report("OK", "privileges", "USAGE and CREATE on the schema")

        cur.execute("SHOW max_connections")
        max_conn = int(cur.fetchone()[0])
        cur.execute("SELECT count(*) FROM pg_stat_activity")
        in_use = cur.fetchone()[0]
        per_worker = db.settings().pool_max + 8 + 1          # portal pool + Data API pools + migrator
        need = workers * per_worker
        headroom = max_conn - in_use
        level = "OK" if need <= headroom * 0.8 else ("WARN" if need <= headroom else "FAIL")
        report(level, "connections", f"{workers} workers can open up to {need}; server allows {max_conn}, "
               f"{in_use} in use now")

        cur.execute("SELECT to_char(now() AT TIME ZONE 'America/New_York', 'YYYY-MM-DD HH24:MI'), "
                    "current_setting('TimeZone')")
        eastern, zone = cur.fetchone()
        report("OK" if zone == "America/New_York" else "FAIL", "session time zone", f"{zone}, now {eastern} ET")

        counts = []
        for table in TABLES:
            if table in have:
                cur.execute(f'SELECT count(*) FROM "{db.schema()}"."{table}"')
                counts.append(f"{table}={cur.fetchone()[0]}")
        report("OK", "rows", ", ".join(counts))

        raw.autocommit = False
        cur.execute("INSERT INTO audit_log (id, action, performed_by) VALUES ('preflight', 'preflight', 'preflight')")
        cur.execute("DELETE FROM audit_log WHERE id = 'preflight'")
        raw.rollback()
        report("OK", "write access", "insert/delete work (rolled back)")
    except Exception as e:
        report("FAIL", "database check", f"{type(e).__name__}: {e}")
    finally:
        raw.close()


def check_leftovers():
    old = [n for n in ("audit_log.db", "rbac.db", "communication_center.db", "data_api_exports.db",
                       "snowflake_query_runner.db", "release_notes.db") if (BACKEND / n).exists()]
    if old:
        report("OK", "old SQLite files", f"{', '.join(old)} still here - no longer read; archive after go-live")


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--workers", type=int, default=1, help="uvicorn workers you will run (the portal runs one)")
    args = parser.parse_args()
    check_files()
    if check_env():
        check_database(args.workers)
    check_leftovers()
    failed = results.count("FAIL")
    print(f"\n{failed} failure(s), {results.count('WARN')} warning(s).")
    sys.exit(1 if failed else 0)


if __name__ == "__main__":
    main()