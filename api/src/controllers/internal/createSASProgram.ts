import fs from 'fs'
import { PreProgramVars, Session } from '../../types'
import {
  generateFileUploadSasCode,
  getLegacyMacrosFolder,
  getMacrosFolder
} from '../../utils'
import {
  asSasMacroValue,
  partitionParameterNames,
  reportDroppedParameterNames
} from '../../utils/programVariables'
import { ExecutionVars } from './'

export const createSASProgram = async (
  program: string,
  preProgramVariables: PreProgramVars,
  vars: ExecutionVars,
  session: Session,
  weboutPath: string,
  headersPath: string,
  tokenFile: string,
  otherArgs?: any
) => {
  const { safe: parameterNames, dropped } = partitionParameterNames(vars)
  // These names are host-owned even when no request path or username is known.
  const safe = parameterNames.filter(
    (name) =>
      !['_url', 'sys_compute_session_owner'].includes(name.toLowerCase())
  )
  reportDroppedParameterNames(dropped)

  const varStatments = safe.reduce(
    (computed: string, key: string) =>
      `${computed}%let ${key}=${asSasMacroValue(vars[key])};\n`,
    ''
  )

  // This template is for a program this server executes itself (SAS 9, js, py) -
  // processProgram routes Viya to createViyaSASProgram - so the callback can be
  // the local listener: the session is a child of this process and reaches
  // loopback. The remote path uses serverUrl, the request's origin.
  const preProgramVarStatments = `
%let _sasjs_tokenfile=${asSasMacroValue(tokenFile)};
%let _sasjs_username=${asSasMacroValue(preProgramVariables?.username)};
%let SYS_COMPUTE_SESSION_OWNER=${asSasMacroValue(preProgramVariables?.username)};
%let _sasjs_userid=${asSasMacroValue(preProgramVariables?.userId)};
%let _sasjs_displayname=${asSasMacroValue(preProgramVariables?.displayName)};
%let _sasjs_apiserverurl=${asSasMacroValue(preProgramVariables?.localServerUrl ?? preProgramVariables?.serverUrl)};
%let _sasjs_apipath=/SASjsApi/stp/execute;
${preProgramVariables?.requestPath ? `%let _URL=${asSasMacroValue(preProgramVariables.requestPath, true)};` : ''}
%let _sasjs_webout_headers=${asSasMacroValue(headersPath)};
%let _metaperson=&_sasjs_displayname;
%let _metauser=&_sasjs_username;

/* the below is here for compatibility and will be removed in a future release */
%let sasjs_stpsrv_header_loc=&_sasjs_webout_headers;

/* both names carry the same value - core releases either side of the _SASJS_
   rename read one of them, so a server upgrade cannot break either */
%let sasjsprocessmode=Stored Program;
%let _sasjs_processmode=Stored Program;

%global SYSPROCESSMODE SYSTCPIPHOSTNAME SYSHOSTINFOLONG;
%macro _sasjs_server_init();
%if "&SYSPROCESSMODE"="" %then %let SYSPROCESSMODE=&_sasjs_processmode;
%if "&SYSTCPIPHOSTNAME"="" %then %let SYSTCPIPHOSTNAME=&_sasjs_apiserverurl;
%mend;
%_sasjs_server_init()

`

  // An absent legacy library must not be inserted: SAS may disable autocall
  // when a specified library cannot be opened.
  const legacyMacros = getLegacyMacrosFolder()
  let hasLegacyMacros = false
  try {
    hasLegacyMacros = (await fs.promises.stat(legacyMacros)).isDirectory()
  } catch (error: any) {
    if (error.code !== 'ENOENT') throw error
  }
  const sasautos = [`"${getMacrosFolder()}"`]
  if (hasLegacyMacros) sasautos.push(`"${legacyMacros}"`)

  program = `
options insert=(SASAUTOS=(${sasautos.join(' ')}));

/* runtime vars */
${varStatments}
filename _webout "${weboutPath}" mod;

/* dynamic user-provided vars */
${preProgramVarStatments}

/* user autoexec starts */
${otherArgs?.userAutoExec ?? ''}
/* user autoexec ends */

/* actual job code */
${program}`

  // if no files are uploaded filesNamesMap will be undefined
  if (otherArgs?.filesNamesMap) {
    const uploadSasCode = await generateFileUploadSasCode(
      otherArgs.filesNamesMap,
      session.path
    )

    // If any files are uploaded, the program needs to be updated with some
    // dynamically generated variables (pointers) for ease of ingestion
    if (uploadSasCode.length > 0) {
      program = `${uploadSasCode}` + program
    }
  }
  return program
}
