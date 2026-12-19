const fs=require('fs'),p=require('pe-library'),r=require('resedit')
async function run(){
 const exe=p.NtExecutable.from(fs.readFileSync('DEM/DEM.exe'),{ignoreCert:true})
 const res=p.NtExecutableResource.from(exe)
 const vi=r.Resource.VersionInfo.fromEntries(res.entries)[0]
 vi.setFileVersion(0,4,1,0,1033);vi.setProductVersion(0,4,1,0,1033)
 vi.setStringValues({lang:1033,codepage:1200},{FileDescription:'DEM',ProductName:'DEM',OriginalFilename:'DEM.exe',InternalName:'DEM',CompanyName:'DEM'})
 vi.outputToResourceEntries(res.entries)
 res.outputResource(exe)
 const result=exe.generate()
 const check=r.Resource.VersionInfo.fromEntries(p.NtExecutableResource.from(p.NtExecutable.from(result)).entries)[0]
 console.log(check.getStringValues({lang:1033,codepage:1200}).ProductVersion)
 fs.writeFileSync('DEM/DEM.exe',Buffer.from(exe.generate()))
}
run()
