/*
 * launcher.c — opens the app from the last Build & Run.
 *
 * System 7 only auto-opens Startup Items from the boot disk, but the app
 * just built is on a second disk. This tiny app sits in the boot disk's
 * Startup Items, finds that disk, launches its app and quits.
 *
 * hfs-patcher.ts marks the disk in the volume's Finder info (drFndrInfo),
 * in two slots System 7 doesn't use:
 *   [6]  'CVML'
 *   [7]  file number of the app, in the disk's root folder
 * No other volume has the mark, so nothing else is ever launched.
 *
 * The mark is erased BEFORE launching, and nothing is launched if that
 * fails. So each build opens once: an app that crashes the Mac can't do it
 * again when the Mac restarts.
 *
 * Built by scripts/build-launcher.mjs, installed by build-boot-disk.sh.
 */

#include <Multiverse.h>

#define kLaunchMark 0x43564D4CL /* 'CVML' */
#define launchNoFileFlags 0x0800 /* not in the Multiversal headers */

QDGlobals qd;

/* PBSetVInfoSync, which the Multiversal headers lack (_HFSDispatch 11). */
#pragma parameter __D0 HSetVInfoSync(__A0)
pascal OSErr HSetVInfoSync(HParmBlkPtr pb) M68K_INLINE(0x700B, 0xA260);

static void Zero(void *p, long n)
{
    char *c = (char *)p;
    while (n-- > 0) *c++ = 0;
}

static OSErr GetVolume(HParamBlockRec *pb, short index, short vRefNum)
{
    Zero(pb, sizeof *pb);
    pb->volumeParam.ioVolIndex = index;
    pb->volumeParam.ioVRefNum = vRefNum;
    return PBHGetVInfoSync(pb);
}

/* Erase the mark and read it back. True only if it is really gone. */
static Boolean ClearMark(short vRefNum)
{
    HParamBlockRec pb;

    if (GetVolume(&pb, 0, vRefNum) != noErr) return false;
    pb.volumeParam.ioVFndrInfo[6] = 0;
    pb.volumeParam.ioVFndrInfo[7] = 0;
    pb.volumeParam.ioVRefNum = vRefNum;
    if (HSetVInfoSync(&pb) != noErr) return false;
    if (FlushVol(NULL, vRefNum) != noErr) return false;
    return GetVolume(&pb, 0, vRefNum) == noErr
        && pb.volumeParam.ioVFndrInfo[6] == 0;
}

/* Find the application with this file number in the volume's root folder. */
static Boolean FindApp(short vRefNum, long fileNum, FSSpec *spec)
{
    CInfoPBRec pb;
    Str255 name;
    short i;

    for (i = 1; ; i++) {
        Zero(&pb, sizeof pb);
        pb.hFileInfo.ioNamePtr = name;
        pb.hFileInfo.ioVRefNum = vRefNum;
        pb.hFileInfo.ioFDirIndex = i;
        pb.hFileInfo.ioDirID = 2; /* the root folder; overwritten each call */
        if (PBGetCatInfoSync(&pb) != noErr) return false;
        if (!(pb.hFileInfo.ioFlAttrib & 0x10) /* not a folder */
            && pb.hFileInfo.ioDirID == fileNum
            && pb.hFileInfo.ioFlFndrInfo.fdType == 0x4150504CL /* 'APPL' */)
            return FSMakeFSSpec(vRefNum, 2, name, spec) == noErr;
    }
}

static void Launch(FSSpec *spec)
{
    LaunchParamBlockRec pb;

    Zero(&pb, sizeof pb);
    pb.launchBlockID = extendedBlock;
    pb.launchEPBLength = extendedBlockLen;
    pb.launchControlFlags = launchContinue | launchNoFileFlags;
    pb.launchAppSpec = spec;
    LaunchApplication(&pb);
    /* If it failed (say, out of memory) the disk is still on the desktop. */
}

int main(void)
{
    HParamBlockRec pb;
    FSSpec app;
    short i;

    InitGraf(&qd.thePort);

    for (i = 1; GetVolume(&pb, i, 0) == noErr; i++) {
        short vRefNum = pb.volumeParam.ioVRefNum;
        long fileNum = pb.volumeParam.ioVFndrInfo[7];

        if (pb.volumeParam.ioVFndrInfo[6] != kLaunchMark) continue;
        if (ClearMark(vRefNum) && FindApp(vRefNum, fileNum, &app))
            Launch(&app);
        break;
    }
    return 0;
}
