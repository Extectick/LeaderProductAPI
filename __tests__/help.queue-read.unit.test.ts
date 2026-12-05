const mockDb={
  helpTicket:{findUnique:jest.fn(),findMany:jest.fn()},
  helpMember:{update:jest.fn()},
  helpMessage:{findFirst:jest.fn(),findMany:jest.fn(),count:jest.fn(),groupBy:jest.fn()},
  helpEvent:{create:jest.fn(),findFirst:jest.fn(),findMany:jest.fn()},
  user:{findMany:jest.fn()},
  $queryRaw:jest.fn(),
  $executeRaw:jest.fn(),
};
jest.mock('../src/prisma/client',()=>({__esModule:true,default:{$transaction:(work:(db:typeof mockDb)=>unknown)=>work(mockDb)}}));
jest.mock('../src/services/serviceAccess',()=>({explainServiceAccessForUser:jest.fn()}));
jest.mock('../src/modules/help/help.assistant',()=>({helpAssistantConfiguration:()=>({enabled:true})}));
import {helpDetail,helpTicketSummaries,readHelpTicket,syncHelpTicket} from '../src/modules/help/help.service';

const owner={userId:1,canManage:false};
const specialist={userId:2,canManage:true};
const colleague={userId:3,canManage:true};
const ticket={id:9,ownerId:1,itRequested:false,status:'OPEN',messageSequence:6,sourceTicketId:null,
  members:[{userId:owner.userId,role:'OWNER',lastReadSequence:1}]};

describe('IT queue read positions',()=>{
  beforeEach(()=>{
    jest.resetAllMocks();
    mockDb.helpTicket.findUnique.mockResolvedValue(ticket);
    mockDb.helpMessage.findMany.mockResolvedValue([]);
    mockDb.helpMessage.findFirst.mockImplementation(async (query: {where: {sequence?: {gt?: number}}}) =>
      query.where.sequence?.gt===undefined ? {sequence:5,attachments:[]} : {sequence:6});
    mockDb.helpMessage.count.mockResolvedValue(1);
    mockDb.helpEvent.findFirst.mockResolvedValue({id:42});
    mockDb.helpEvent.findMany.mockResolvedValue([]);
    mockDb.user.findMany.mockResolvedValue([]);
    mockDb.$queryRaw.mockResolvedValue([]);
  });

  it('stores the visible boundary privately without joining or writing a shared event',async()=>{
    await expect(readHelpTicket(9,specialist,6,'preview')).resolves.toEqual({
      changed:'preview',lastReadSequence:5,lastSequence:6,unreadCount:1,snapshotCursor:42,
    });
    expect(mockDb.$queryRaw.mock.calls[0][0].values).toEqual([2,9]);
    expect(mockDb.$executeRaw.mock.calls[1].slice(1)).toEqual([2,9,5]);
    expect(mockDb.helpMember.update).not.toHaveBeenCalled();
    expect(mockDb.helpEvent.create).not.toHaveBeenCalled();
    expect(mockDb.helpMessage.findFirst.mock.calls[0][0].where.kind).toEqual({not:'ASSISTANT_PROGRESS'});
  });

  it('fences stale, duplicate and unauthorized previews',async()=>{
    mockDb.$queryRaw.mockResolvedValue([{ticketId:9,lastReadSequence:5}]);
    await expect(readHelpTicket(9,specialist,4,'preview')).resolves.toMatchObject({changed:null,lastReadSequence:5});
    expect(mockDb.$executeRaw).toHaveBeenCalledTimes(1); // The only SQL write API call takes the ticket lock.
    await expect(readHelpTicket(9,{...specialist,canManage:false},6,'preview')).rejects.toMatchObject({status:404});
    await expect(readHelpTicket(9,specialist,undefined,'preview')).rejects.toMatchObject({status:403});
    await expect(readHelpTicket(9,specialist,6)).rejects.toMatchObject({status:404});
    expect(mockDb.helpMember.update).not.toHaveBeenCalled();
    expect(mockDb.helpEvent.create).not.toHaveBeenCalled();
  });

  it('returns the saved position consistently to the same reader only',async()=>{
    mockDb.$queryRaw.mockImplementation((sql:{values:number[]})=>Promise.resolve(
      sql.values[0]===specialist.userId ? [{ticketId:9,lastReadSequence:5}] : []));
    const detail=await helpDetail(9,specialist);
    expect(detail).toMatchObject({lastReadSequence:5,firstUnreadSequence:6,ticket:{lastReadSequence:5,
      canMarkRead:true,itRequested:false,aiEnabled:true,members:[{userId:1,lastReadSequence:1}]}});
    expect(await syncHelpTicket(9,specialist)).toMatchObject({lastReadSequence:5,ticket:{lastReadSequence:5}});
    expect(await helpDetail(9,colleague)).toMatchObject({lastReadSequence:0,ticket:{lastReadSequence:0}});
    expect(await helpDetail(9,owner)).toMatchObject({lastReadSequence:1,ticket:{lastReadSequence:1}});
    expect(mockDb.$queryRaw).toHaveBeenCalledTimes(3);
  });

  it('uses one private-position lookup per queue batch for both counters and DTOs',async()=>{
    mockDb.helpTicket.findMany.mockResolvedValue([ticket,{...ticket,id:10}]);
    mockDb.helpMessage.groupBy.mockResolvedValue([{ticketId:9,_count:{_all:1}},{ticketId:10,_count:{_all:6}}]);
    mockDb.$queryRaw.mockResolvedValueOnce([]).mockResolvedValueOnce([{ticketId:9,lastReadSequence:5}]);
    expect(await helpTicketSummaries(specialist,[9,10])).toMatchObject({tickets:[
      {id:9,unreadCount:1,lastReadSequence:5},
      {id:10,unreadCount:6,lastReadSequence:0},
    ]});
    expect(mockDb.$queryRaw).toHaveBeenCalledTimes(2); // Tail lookup plus reader's batch.
    expect(mockDb.$queryRaw.mock.calls[1][0].values).toEqual([2,9,10]);
    expect(mockDb.helpMessage.groupBy.mock.calls[0][0].where.AND[2].OR).toEqual([
      {ticketId:9,sequence:{gt:5}},{ticketId:10,sequence:{gt:0}},
    ]);
  });

  it('keeps the previous preview private after claim and publishes normal later reads',async()=>{
    mockDb.helpTicket.findUnique.mockResolvedValue({...ticket,itRequested:true,
      members:[...ticket.members,{userId:2,role:'IT',lastReadSequence:0}]});
    mockDb.$queryRaw.mockResolvedValue([{ticketId:9,lastReadSequence:4}]);
    expect(await helpDetail(9,specialist)).toMatchObject({lastReadSequence:4,ticket:{members:[
      {userId:1,lastReadSequence:1},{userId:2,lastReadSequence:0},
    ]}});
    await expect(readHelpTicket(9,specialist,5,'preview')).resolves.toMatchObject({changed:'preview'});
    expect(mockDb.helpEvent.create).not.toHaveBeenCalled();
    expect(mockDb.helpMember.update).not.toHaveBeenCalled();

    mockDb.$queryRaw.mockResolvedValue([{ticketId:9,lastReadSequence:5}]);
    mockDb.helpMessage.findFirst.mockResolvedValue({sequence:6});
    await expect(readHelpTicket(9,specialist,6)).resolves.toMatchObject({changed:'participant',lastReadSequence:6});
    expect(mockDb.helpMember.update).toHaveBeenCalledWith({where:{ticketId_userId:{ticketId:9,userId:2}},data:{lastReadSequence:6}});
    expect(mockDb.helpEvent.create).toHaveBeenCalledWith({data:expect.objectContaining({ticketId:9,actorId:2,type:'READ_UPDATED'})});
  });
});
